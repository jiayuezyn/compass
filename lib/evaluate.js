/**
 * lib/evaluate.js — shared listing evaluation: rule-based matching, scam detection,
 * and rail/walk/car commute computation.
 *
 * Extracted out of server.js so both the on-demand POST /api/match path and the
 * proactive lib/monitor.js loop score listings through exactly one code path.
 */

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { hasLLM, callLLM, safeParseJSON } = require('./llm');
const gtfs = require('./gtfs');

// static reference data (tracked); data/ is runtime-only and gitignored
const DATA = require('./market-price-bands.json');
const PRICE_BANDS = DATA.marketPriceBands;

const OVERPASS_URLS = [
  (process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter'),
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
].map(u => u.replace(/\/$/, ''));
const OSRM_URL = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');

// ---------- geo ----------
const haversine = (a, b) => {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};

const tierForArea = (area) => {
  const a = (area || '').toLowerCase();
  for (const [tier, def] of Object.entries(PRICE_BANDS.tiers)) {
    if (def.areas.some(x => a.includes(x.toLowerCase()) || x.toLowerCase().includes(a))) return tier;
  }
  return 'outer_suburb';
};

const bandForListing = (listing) => {
  const tier = listing.tier || tierForArea(listing.area);
  const band = PRICE_BANDS.tiers[tier]?.[listing.roomType] || PRICE_BANDS.tiers.outer_suburb[listing.roomType] || PRICE_BANDS.tiers.outer_suburb.master;
  return { tier, band };
};

// Malaysian rail transit networks (MRT/BRT/LRT/Monorail/KTM). Bus excluded.
const RAIL_NETWORKS = {
  'kelana jaya': { mode: 'LRT', speed_kmh: 35, headway_min: 4 },
  'ampang': { mode: 'LRT', speed_kmh: 32, headway_min: 5 },
  'sri petaling': { mode: 'LRT', speed_kmh: 32, headway_min: 5 },
  'shah alam': { mode: 'LRT', speed_kmh: 35, headway_min: 5 },
  'kajang': { mode: 'MRT', speed_kmh: 45, headway_min: 4 },
  'putrajaya': { mode: 'MRT', speed_kmh: 45, headway_min: 5 },
  'kl monorail': { mode: 'Monorail', speed_kmh: 30, headway_min: 5 },
  'sunway brt': { mode: 'BRT', speed_kmh: 30, headway_min: 6 },
  'skypark link': { mode: 'LRT', speed_kmh: 50, headway_min: 15 },
  'ktm': { mode: 'KTM', speed_kmh: 50, headway_min: 10 }
};

const inferMode = (station) => {
  const name = `${station.tags?.network || ''} ${station.tags?.railway || ''} ${station.tags?.name || ''} ${station.tags?.operator || ''}`.toLowerCase();
  if (station.tags?.bus === 'yes' || station.tags?.brt === 'yes' || name.includes('brt') || name.includes('bus rapid')) return 'BRT';
  if (name.includes('monorail')) return 'Monorail';
  if (name.includes('mrt')) return 'MRT';
  if (name.includes('lrt')) return 'LRT';
  if (name.includes('ktm') || name.includes('komuter') || (station.tags?.railway === 'station' && name.includes('keretapi'))) return 'KTM';
  if (name.includes('erl') || name.includes('klia') || name.includes('transit')) return 'ERL';
  return 'rail';
};

const isCountedMode = (mode) => ['MRT', 'BRT', 'LRT', 'Monorail', 'KTM', 'ERL', 'rail'].includes(mode);

// ---------- matching (rule-based + LLM enrichment) ----------
function ruleMatchScore(criteria, listing) {
  let score = 50, reasons = [], blocks = [];
  const c = criteria;

  if (c.roomType && listing.roomType && listing.roomType !== c.roomType) blocks.push(`wants ${c.roomType} room, listing is ${listing.roomType}`);
  if (c.bathroom && listing.bathroom && listing.bathroom !== c.bathroom) blocks.push(`wants ${c.bathroom} bathroom, listing has ${listing.bathroom}`);
  if (c.electric && listing.electric && listing.electric !== c.electric) blocks.push(`wants ${c.electric} electric, listing is ${listing.electric}`);
  if (c.window === true && listing.hasWindow === false) blocks.push('wants window, listing has none');
  if (c.window === false && listing.hasWindow === true) blocks.push('wants no window, listing has window');
  if (c.ac === true && listing.ac === false) blocks.push('wants aircond, listing has none');
  if (c.furnished === true && listing.furnished === false) blocks.push('wants furnished, listing is unfurnished');
  if (c.furnished === false && listing.furnished === true) blocks.push('wants unfurnished, listing is furnished');
  if (c.parking === true && listing.parking === false) blocks.push('wants parking, listing has none');
  if (c.pax && listing.pax && listing.pax < c.pax) blocks.push(`needs ${c.pax} pax, listing fits ${listing.pax}`);

  if (blocks.length) return { score: 0, reasons: blocks, blocks };

  if (c.bathroom && listing.bathroom === c.bathroom) { score += 12; reasons.push(`${c.bathroom} bathroom ✓`); }
  if (c.electric && listing.electric === c.electric) { score += 8; reasons.push(`${c.electric} electric ✓`); }
  if (c.window === true && listing.hasWindow) { score += 8; reasons.push('has window ✓'); }
  if (c.ac === true && listing.ac) { score += 6; reasons.push('aircond ✓'); }
  if (c.furnished === true && listing.furnished) { score += 5; reasons.push('furnished ✓'); }
  if (c.parking === true && listing.parking) { score += 5; reasons.push('parking ✓'); }
  if (c.pax && listing.pax && listing.pax >= c.pax) { score += 5; reasons.push(`fits ${c.pax} pax ✓`); }

  const desc = (listing.description || '').toLowerCase();
  for (const m of (c.musts || [])) {
    if (keywordIn(desc, m)) { score += 4; reasons.push(`mentions "${m}" ✓`); }
  }
  for (const a of (c.avoids || [])) {
    if (keywordIn(desc, a)) { score -= 10; reasons.push(`mentions avoided "${a}" ✗`); }
  }
  if (c.diet === 'halal') {
    if (/halal|muslim|no pork|qibla/.test(desc)) { score += 6; reasons.push('halal-friendly ✓'); }
    else if (/pork|non-halal|beer|alcohol/.test(desc)) { score -= 8; reasons.push('non-halal kitchen ✗'); }
  }
  if (c.gender === 'female' && /female only|ladies only|working ladies|girls? only/.test(desc)) { score += 4; reasons.push('female-preferred ✓'); }

  score = Math.max(0, Math.min(100, score));
  return { score, reasons, blocks: [] };
}

const keywordIn = (desc, phrase) => {
  const p = phrase.toLowerCase().trim();
  if (!p) return false;
  const tokens = p.split(/\s+/).filter(w => w.length > 2 && !/^(want|need|the|a|an|with|near|have|room)\b/.test(w));
  if (tokens.length === 0) return desc.includes(p);
  return tokens.some(tok => desc.includes(tok));
};

/**
 * @param {Object} usageTracker - optional lib/llm.js createUsageTracker() instance;
 *   when provided, this call's token usage is recorded under callType 'match'.
 */
async function llmMatchOne(criteria, listing, usageTracker = null) {
  const sys = `You evaluate whether a room rental listing meets a user's criteria by reading the listing's free-text description.
Return ONLY JSON: {"meets": true|false, "score": 0-100, "reasons": string[], "notes": string}
Be strict about hard requirements but lenient on soft preferences. If a hard requirement is violated, meets=false and score<30. Malaysian rental context.`;
  const user = `CRITERIA:\n${JSON.stringify(criteria, null, 2)}\n\nLISTING:\nid: ${listing.id}\ntitle: ${listing.title}\nroomType: ${listing.roomType}, bathroom: ${listing.bathroom}, electric: ${listing.electric}, window: ${listing.hasWindow}, ac: ${listing.ac}, furnished: ${listing.furnished}, parking: ${listing.parking}, pax: ${listing.pax}\ndescription: """${listing.description}"""`;
  try {
    const { content, usage } = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], { json: true });
    if (usageTracker) usageTracker.add('match', usage);
    if (content) {
      const obj = safeParseJSON(content);
      if (obj && typeof obj.score === 'number') return obj;
    }
  } catch (e) { /* fall through */ }
  return null;
}

// ---------- scam detection ----------
function scamCheck(listing) {
  const flags = [];
  let riskScore = 0;

  const { band } = bandForListing(listing);
  if (listing.price && band && listing.price < band.low) {
    const dropPct = Math.round((1 - listing.price / band.low) * 100);
    riskScore += Math.min(60, 25 + dropPct);
    flags.push({
      type: 'below_market', severity: dropPct > 25 ? 'high' : 'medium',
      message: `Price RM${listing.price} is ${dropPct}% below the local market floor (RM${band.low} for ${listing.roomType} room in ${listing.area}).`
    });
  } else if (listing.price && band && listing.price < band.median * 0.75) {
    riskScore += 20;
    flags.push({ type: 'below_market', severity: 'medium', message: `Price is well below the local median (RM${band.median}).` });
  }

  const text = `${listing.title || ''} ${listing.description || ''} ${listing.agentName || ''}`.toLowerCase();
  const bookingPatterns = [
    { re: /(transfer|bank in|pay).*(deposit|booking)/, msg: 'Asks to transfer deposit/booking fee before viewing.' },
    { re: /booking fee/, msg: 'Mentions a "booking fee" — classic advance-fee rental scam.' },
    { re: /(confirm|secure).*(booking|reservation)/, msg: 'Asks to pay to confirm booking/reservation.' },
    { re: /pay.*(before viewing|before view|prior to viewing)/, msg: 'Requests payment before viewing.' }
  ];
  for (const p of bookingPatterns) {
    if (p.re.test(text)) { riskScore += 35; flags.push({ type: 'booking_fee', severity: 'high', message: p.msg }); }
  }
  if (/(owner.*overseas|currently in (uk|us|australia|singapore|dubai)|out of country|cannot meet|unable to meet|not in malaysia)/.test(text)) {
    riskScore += 25; flags.push({ type: 'overseas_owner', severity: 'high', message: 'Claims owner is overseas / cannot meet in person.' });
  }
  if (/(urgent|fast|quick|today only|first come|first to pay|many interested)/.test(text)) {
    riskScore += 15; flags.push({ type: 'pressure', severity: 'medium', message: 'High-pressure / false-urgency language.' });
  }
  if (/(no viewing|cannot view|viewing not available|keys? with)/.test(text)) {
    riskScore += 20; flags.push({ type: 'no_viewing', severity: 'high', message: 'Viewing is refused or restricted.' });
  }
  // Untraceable-payment request — a strong advance-fee-scam signal common across
  // open rental-scam-detection datasets (crypto/gift-card/wire-transfer-to-a-stranger
  // requests are close to unrecoverable once sent, unlike a normal bank transfer).
  if (/(pay.*(bitcoin|crypto|usdt|ethereum)|gift card|itunes card|google play card|western union|moneygram|wire transfer to)/.test(text)) {
    riskScore += 40; flags.push({ type: 'untraceable_payment', severity: 'high', message: 'Asks for payment via crypto/gift cards/wire transfer to a stranger — effectively unrecoverable if sent.' });
  }
  // Upfront ID/passport request before any viewing or agreement — a common precursor
  // to identity-document scams in rental listings, distinct from the routine ID copy a
  // legitimate landlord asks for at actual tenancy signing.
  if (/(send.*(ic|identity card|passport|mykad).*(before|first)|upload.*(ic|passport|mykad).*(to (view|book|secure)))/.test(text)) {
    riskScore += 20; flags.push({ type: 'id_upfront', severity: 'medium', message: 'Asks for an IC/passport copy before viewing or signing anything — hold off until a tenancy agreement.' });
  }
  // WhatsApp-only contact with no way to verify the person/agency independently —
  // common in scam listings that avoid any channel leaving a paper trail.
  if (/(whatsapp only|only.*whatsapp|contact.*whatsapp.*no calls|no calls.*only.*whatsapp)/.test(text)) {
    riskScore += 15; flags.push({ type: 'contact_only_whatsapp', severity: 'medium', message: 'Insists on WhatsApp-only contact with no other way to verify the agent/owner.' });
  }

  riskScore = Math.min(100, riskScore);
  const verdict = riskScore >= 50 ? 'likely_scam' : riskScore >= 25 ? 'suspicious' : 'clean';
  return { riskScore, verdict, flags, marketBand: band };
}

// ---------- transit: Overpass + OSRM ----------
async function overpassQuery(q) {
  let data = null, lastErr = null;
  for (const base of OVERPASS_URLS) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(`${base}/interpreter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json', 'User-Agent': 'Compass/1.0 room-finder (OpenStreetMap)' },
        body: 'data=' + encodeURIComponent(q),
        signal: controller.signal
      });
      clearTimeout(t);
      if (!res.ok) { lastErr = new Error(`Overpass ${base} ${res.status}`); continue; }
      data = await res.json();
      break;
    } catch (e) { clearTimeout(t); lastErr = e; continue; }
  }
  if (!data) { logger.warn('commute', `All Overpass mirrors failed: ${lastErr?.message}`); return []; }
  return data.elements || [];
}

const railStationFilter = (boundsClause) => [
  `node["railway"~"station|monorail|halt"](${boundsClause})`,
  `node["public_transport"="station"](${boundsClause})`,
  `node["station"="light_rail"](${boundsClause})`,
  `node["brt"="yes"](${boundsClause})`,
  `way["railway"~"station|monorail|light_rail"](${boundsClause})`
].join(';') + ';';

async function rawStationQueryAround(lat, lng, radiusM) {
  const q = `[out:json][timeout:25];(${railStationFilter(`around:${radiusM},${lat},${lng}`)});out center tags 80;`;
  return overpassQuery(q);
}

async function rawStationQueryBbox(bbox) {
  const boundsClause = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  const q = `[out:json][timeout:25];(${railStationFilter(boundsClause)});out center tags 80;`;
  return overpassQuery(q);
}

// Stations whose network/line tags match a given transit line name (e.g. "Kelana Jaya"),
// constrained to the Klang Valley bbox for sanity + Overpass performance.
async function rawStationQueryByLine(line, bbox) {
  const esc = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundsClause = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  const q = `[out:json][timeout:25];(` +
    `node["railway"~"station|monorail|halt"]["network"~"${esc}",i](${boundsClause});` +
    `node["railway"~"station|monorail|halt"]["line"~"${esc}",i](${boundsClause});` +
    `node["public_transport"="station"]["network"~"${esc}",i](${boundsClause});` +
    `way["railway"~"station|monorail|light_rail"]["network"~"${esc}",i](${boundsClause});` +
    `);out center tags 80;`;
  return overpassQuery(q);
}

// Extract a rough "how many lines does this node serve" signal from raw OSM tags —
// `line`/`subway_lines`/`routes` are semicolon/comma-separated on some nodes; `network`
// is the fallback single value. Real interchange detection (below) mostly relies on
// grouping co-located station nodes instead, since most Malaysian rail nodes carry only
// a single `network` tag even at interchange stations (each network gets its own node).
function extractLineTags(tags) {
  if (!tags) return [];
  const raw = [tags.line, tags.subway_lines, tags.routes, tags.network].filter(Boolean).join(';');
  return [...new Set(raw.split(/[;,]/).map(s => s.trim()).filter(Boolean))];
}

function elementsToStations(elements, refPoint) {
  const seen = new Set();
  const stations = [];
  for (const el of elements) {
    const lat2 = el.lat ?? el.center?.lat;
    const lng2 = el.lon ?? el.center?.lon;
    if (lat2 == null) continue;
    const mode = inferMode(el);
    if (!isCountedMode(mode)) continue;
    const name = el.tags?.name || el.tags?.['name:en'] || `${mode} station`;
    if (/^(a|b|c|d|e|north|south|east|west)\s*(entrance|exit)?$/i.test(name) && !el.tags?.railway?.includes('station') && el.tags?.station !== 'light_rail') continue;
    const key = name.toLowerCase() + mode;
    if (seen.has(key)) continue;
    seen.add(key);
    const d = refPoint ? Math.round(haversine(refPoint, { lat: lat2, lng: lng2 })) : null;
    stations.push({ name, mode, network: el.tags?.network || '', lineTags: extractLineTags(el.tags), distM: d, lat: lat2, lng: lng2 });
  }
  return stations;
}

async function findNearbyStations(lat, lng, radiusM = 1000) {
  const elements = await rawStationQueryAround(lat, lng, radiusM);
  if (elements.length) {
    const stations = elementsToStations(elements, { lat, lng });
    stations.sort((a, b) => a.distM - b.distM);
    return stations.slice(0, 6).map(({ lineTags, ...s }) => s);
  }
  // Overpass down or genuinely found nothing — fall back to the official GTFS station
  // list already held in memory (lib/gtfs.js), so a 3rd-party mirror outage doesn't
  // make every commute report "unreachable". Real operator data, no extra network call.
  const gtfsStations = gtfs.nearbyGtfsStations(lat, lng, radiusM);
  if (!gtfsStations.length) return [];
  logger.info('commute', `Overpass returned nothing near (${lat.toFixed(4)},${lng.toFixed(4)}) — using ${gtfsStations.length} GTFS station(s) instead`);
  return gtfsStations.slice(0, 6).map(s => {
    const net = s.networks[0] || '';
    return { name: s.name, mode: RAIL_NETWORKS[net]?.mode || 'rail', network: net, distM: s.distM, lat: s.lat, lng: s.lng };
  });
}

// ---------- convenient-place discovery (Option A: interchanges rank first) ----------
// Rough bbox covering KL + PJ + Subang + Cheras — used as the default "no destination
// given" search area and to constrain line-name queries.
const KLANG_VALLEY_BBOX = { south: 2.95, west: 101.55, north: 3.25, east: 101.78 };

// Interchange heuristic: most Malaysian rail nodes carry only a single-value `network`
// tag even at true interchange stations, because each operator gets its own OSM node
// rather than one node with a multi-value tag (e.g. KL Sentral has separate KTM/MRT/
// Monorail/Kelana-Jaya-LRT nodes a few dozen meters apart, all named "KL Sentral").
// So we group same/similar-named station nodes within INTERCHANGE_GROUP_M of each other
// into one "place", and count each group member's network (or line/subway_lines/routes
// tags, when present) as a distinct line. A place is an interchange when the group's
// combined line count is >= 2. This also catches the rarer case of a single node whose
// tags DO list multiple lines directly.
const INTERCHANGE_GROUP_M = 250;

function normalizeStationName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/\b(station|stesen|terminal|interchange)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function computeInterchangePlaces(stations) {
  const groups = [];
  for (const s of stations) {
    const norm = normalizeStationName(s.name);
    let g = groups.find(g =>
      (norm && g.norm && (g.norm === norm || g.norm.includes(norm) || norm.includes(g.norm))) &&
      haversine(g.centroid, s) < INTERCHANGE_GROUP_M
    );
    if (!g) {
      g = { norm, name: s.name, centroid: { lat: s.lat, lng: s.lng }, members: [] };
      groups.push(g);
    }
    g.members.push(s);
  }
  return groups.map(g => {
    const lines = new Set();
    for (const m of g.members) {
      // Official GTFS station→line data (lib/gtfs.js) wins when it recognizes this stop
      // name — it's the operator's own line assignment, not an OSM-tag guess. Falls
      // through to the OSM-derived tags whenever the feed is cold/unreachable/unmatched.
      const gtfsNets = gtfs.gtfsNetworksForName(m.name);
      if (gtfsNets && gtfsNets.length) { gtfsNets.forEach(l => lines.add(l)); continue; }
      if (m.lineTags && m.lineTags.length) m.lineTags.forEach(l => lines.add(l.toLowerCase()));
      else lines.add((m.network || m.mode).toLowerCase());
    }
    const avgLat = g.members.reduce((a, m) => a + m.lat, 0) / g.members.length;
    const avgLng = g.members.reduce((a, m) => a + m.lng, 0) / g.members.length;
    return {
      name: g.name,
      lat: avgLat,
      lng: avgLng,
      mode: g.members[0].mode,
      lines: [...lines],
      interchange: lines.size >= 2,
      distM: g.members[0].distM ?? null
    };
  });
}

// Nominatim place lookup — returns centroid + bounding box for an area name
// (e.g. "Petaling Jaya"). Used only for the `area` case; separate from server.js's
// /api/geocode endpoint (which is used for the hard-destination UI field).
async function geocodeAreaBbox(area) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=my&q=${encodeURIComponent(area + ', Malaysia')}`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url, { headers: { 'User-Agent': 'Compass/1.0 room-finder (OpenStreetMap)' }, signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`Nominatim ${res.status}`);
    const data = await res.json();
    const top = data?.[0];
    if (!top) return null;
    const [south, north, west, east] = (top.boundingbox || []).map(Number);
    if ([south, north, west, east].some(Number.isNaN)) return null;
    return { south, north, west, east, lat: parseFloat(top.lat), lng: parseFloat(top.lon), display: top.display_name };
  } catch (e) {
    logger.warn('commute', `Nominatim geocode failed for area "${area}": ${e.message}`);
    return null;
  }
}

/**
 * findConvenientPlaces({ transportMode, dest?, area?, line? }) — discovers the commute
 * targets to search/route against, instead of requiring the user's hard destination.
 * Four cases (checked in this priority order — dest > line > area > none):
 *  - dest {lat,lng}: stations within 1km PLUS major interchanges within 4km, ranked
 *    with interchanges first.
 *  - line "Kelana Jaya": stations whose network/line tags match that line name
 *    (Klang-Valley-bounded), interchanges on that line ranked first.
 *  - area "Petaling Jaya": Nominatim-geocode the area, then all stations in its bbox,
 *    ranked by interchange-ness.
 *  - none of the above: major Klang Valley interchanges (KL Sentral, Bandar Tasik
 *    Selatan, etc.) as the default convenient hubs.
 * car/walk modes don't benefit from OSM station discovery — falls back to the hard
 * dest (as a single target) or the area centroid; returns [] (no invented target) if
 * neither is given, so callers can skip commute rather than fabricate one.
 * Returns ranked [{name, lat, lng, mode, lines:[], interchange, distM?}], top 8.
 */
async function findConvenientPlaces({ transportMode = 'transit', dest, area, line } = {}) {
  if (transportMode === 'car' || transportMode === 'walk') {
    if (dest?.lat != null) {
      return [{ name: dest.name || 'Destination', lat: dest.lat, lng: dest.lng, mode: transportMode, lines: [], interchange: false, distM: 0 }];
    }
    if (area) {
      const geo = await geocodeAreaBbox(area);
      if (geo) return [{ name: area, lat: geo.lat, lng: geo.lng, mode: transportMode, lines: [], interchange: false, distM: 0 }];
    }
    return [];
  }

  let elements = [];
  let refPoint = null;

  if (dest?.lat != null) {
    // wide ring: all rail stations within 8 km — with rail transfers (the commute graph
    // handles them), a station across town can still be a reasonable commute, so the
    // target SET should not be just the destination's neighbourhood
    const [near, wide] = await Promise.all([
      rawStationQueryAround(dest.lat, dest.lng, 1000),
      rawStationQueryAround(dest.lat, dest.lng, 8000)
    ]);
    elements = [...near, ...wide];
    refPoint = dest;
  } else if (line) {
    elements = await rawStationQueryByLine(line, KLANG_VALLEY_BBOX);
    refPoint = null;
  } else if (area) {
    const geo = await geocodeAreaBbox(area);
    if (!geo) { logger.warn('commute', `Could not geocode area "${area}" for convenient-place discovery`); return []; }
    elements = await rawStationQueryBbox(geo);
    refPoint = { lat: geo.lat, lng: geo.lng };
  } else {
    elements = await rawStationQueryBbox(KLANG_VALLEY_BBOX);
    refPoint = null;
  }

  if (!elements.length) return [];

  const stations = elementsToStations(elements, refPoint);
  if (!stations.length) return [];

  const places = computeInterchangePlaces(stations);
  places.sort((a, b) => {
    if (a.interchange !== b.interchange) return a.interchange ? -1 : 1;
    if (b.lines.length !== a.lines.length) return b.lines.length - a.lines.length;
    if (a.distM != null && b.distM != null) return a.distM - b.distM;
    return a.name.localeCompare(b.name);
  });

  return places.slice(0, 12); // more targets = each listing is commuted to its BEST match, not just the nearest hub
}

// fallback speeds (km/h) and road-wiggle factor when OSRM is unreachable, per profile
const FALLBACK_PROFILE = {
  walking: { speedKmh: 5, wiggle: 1.3 },
  driving: { speedKmh: 25, wiggle: 1.4 }, // KL urban traffic average
};

async function osrmRoute(a, b, profile = 'walking') {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `${OSRM_URL}/route/v1/${profile}/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`OSRM ${res.status}`);
    const data = await res.json();
    const r = data?.routes?.[0];
    if (!r) return null;
    return { meters: Math.round(r.distance), minutes: Math.round(r.duration / 60) };
  } catch (e) {
    clearTimeout(t);
    const { speedKmh, wiggle } = FALLBACK_PROFILE[profile] || FALLBACK_PROFILE.walking;
    const d = haversine(a, b) * wiggle;
    return { meters: Math.round(d), minutes: Math.round((d / 1000) / speedKmh * 60) };
  }
}

async function osrmWalk(a, b) {
  return osrmRoute(a, b, 'walking');
}

// Prasarana/KTM line-code prefixes embedded in station names (e.g. "KJ15 KL Sentral" ->
// Kelana Jaya Line). Curated/legacy stations (tools/curate_stations.js) don't carry an
// OSM `network` tag, only these embedded line codes — live Overpass stations already
// have `network` set directly and don't need this fallback.
const LINE_CODE_PREFIX = {
  KJ: 'kelana jaya', AG: 'ampang', SP: 'ampang', PY: 'putrajaya', KG: 'kajang',
  MR: 'kl monorail', SB: 'sunway brt'
};
// Modes that are (in the Klang Valley) inherently single-network, so the mode itself
// is a safe network fallback when no tag/line-code is available.
const SINGLE_NETWORK_MODE = { KTM: 'ktm', Monorail: 'kl monorail', BRT: 'sunway brt' };

// Live OSM `network` tags spell out the full official line name (e.g. "Kelana Jaya
// Line", "Sungai Buloh-Serdang-Putrajaya Line", "KTM Komuter") rather than our short
// canonical RAIL_NETWORKS keys — fold any raw network/line string down to a canonical
// key by substring match wherever one of our known keys appears in it.
const CANONICAL_NETWORKS = Object.keys(RAIL_NETWORKS);
function canonicalizeNetworkName(raw) {
  const s = String(raw).toLowerCase();
  for (const key of CANONICAL_NETWORKS) {
    if (s.includes(key)) return key;
  }
  return s;
}

// Resolve the set of network/line names a station belongs to, trying (in order) the OSM
// `network` tag, the `lines` array (interchange targets from findConvenientPlaces), the
// embedded line-code prefix, then the single-network-mode fallback above.
function stationNetworks(station) {
  const raw = new Set();
  // Official GTFS overlay wins when the feed recognizes this stop name (see
  // computeInterchangePlaces above for why) — everything else here is the fallback
  // chain for stations the feed doesn't have or when it's unreachable.
  const gtfsNets = gtfs.gtfsNetworksForName(station.name);
  if (gtfsNets && gtfsNets.length) gtfsNets.forEach(n => raw.add(n));
  if (station.network) raw.add(station.network.toLowerCase());
  if (Array.isArray(station.lines)) station.lines.forEach(l => raw.add(String(l).toLowerCase()));
  if (!raw.size) {
    const m = (station.name || '').match(/\b([A-Z]{2,3})\d/);
    if (m && LINE_CODE_PREFIX[m[1]]) raw.add(LINE_CODE_PREFIX[m[1]]);
  }
  if (!raw.size && SINGLE_NETWORK_MODE[station.mode]) raw.add(SINGLE_NETWORK_MODE[station.mode]);
  return new Set([...raw].map(canonicalizeNetworkName));
}

// Shared network name between two stations, or null if they don't share one (i.e. a
// transfer is needed to get from one to the other).
function sharedNetwork(a, b) {
  const na = stationNetworks(a), nb = stationNetworks(b);
  for (const n of na) if (nb.has(n)) return n;
  return null;
}

const WALK_SPEED_KMH = 5; // matches FALLBACK_PROFILE.walking
const DIRECT_TOTAL_MAX_MIN = 45; // beyond this, "direct" isn't worth preferring over a faster transfer
const DIRECT_WALK_MAX_KM = 0.8; // beyond this walk to a same-line station, prefer a closer transfer route instead

// Among origin x dest station pairs, prefer a DIRECT (same-network/line) ride over a
// TRANSFER — a direct ride is reliably better UX even when a transfer route is a couple
// minutes faster. A transfer is only picked when no direct pair exists, or the best
// direct pair is impractical (too slow, or too far to walk to).
function estimateRailRide(originStations, destStations) {
  if (!originStations.length || !destStations.length) return null;

  const pairs = [];
  for (const o of originStations.slice(0, 3)) {
    for (const d of destStations.slice(0, 3)) {
      const net = sharedNetwork(o, d);
      const fromNetwork = net || [...stationNetworks(o)][0] || '';
      const toNetwork = net || [...stationNetworks(d)][0] || '';
      const rideKm = (haversine(o, d) * 1.25) / 1000;

      // Prefer the real GTFS-timetable shortest path (Dijkstra over actual station-
      // to-station ride minutes + real interchange transfers) — falls back to the
      // haversine+speed guess only when the graph isn't ready or doesn't cover
      // these two stations (e.g. one is OSM-only with no GTFS match nearby).
      const graphResult = gtfs.shortestRailMinutes(o, d);
      const direct = graphResult ? graphResult.direct : !!net;
      const transferCount = graphResult ? graphResult.transferCount : (direct ? 0 : 1);
      const rideMin = graphResult ? graphResult.minutes : (() => {
        const speed = (RAIL_NETWORKS[fromNetwork]?.speed_kmh) || (RAIL_NETWORKS[toNetwork]?.speed_kmh) ||
          ({ MRT: 45, LRT: 35, Monorail: 30, BRT: 30, KTM: 50, ERL: 60 }[o.mode] || 40);
        return (rideKm / speed) * 60;
      })();

      const originWalkKm = (o.distM ?? 0) / 1000;
      const destWalkKm = (d.distM ?? 0) / 1000;
      const walkKm = +(originWalkKm + destWalkKm).toFixed(2);
      const walkMin = Math.round((originWalkKm + destWalkKm) / WALK_SPEED_KMH * 60);
      const transferMin = direct ? 0 : 8;
      pairs.push({
        direct, transferCount, rideMin, rideKm: +rideKm.toFixed(2), walkKm, walkMin,
        total: rideMin + transferMin, originWalkKm,
        fromStation: o.name, toStation: d.name, fromMode: o.mode, toMode: d.mode, fromNetwork, toNetwork
      });
    }
  }

  const finalize = (pair, reason) => {
    const { originWalkKm, ...rest } = pair;
    return { ...rest, reason };
  };

  const directPairs = pairs.filter(p => p.direct);
  const bestDirect = directPairs.length ? directPairs.reduce((a, b) => (b.total < a.total ? b : a)) : null;
  const directGoodEnough = bestDirect && bestDirect.total <= DIRECT_TOTAL_MAX_MIN && bestDirect.originWalkKm <= DIRECT_WALK_MAX_KM;
  if (directGoodEnough) return finalize(bestDirect, 'direct same-line');

  const transferPairs = pairs.filter(p => !p.direct);
  const bestTransfer = transferPairs.length ? transferPairs.reduce((a, b) => (b.total < a.total ? b : a)) : null;
  if (bestTransfer) return finalize(bestTransfer, bestDirect ? 'transfer (direct too far)' : 'transfer (no direct option)');

  // No transfer option exists at all (every pair shares a network) — direct is the only choice.
  return bestDirect ? finalize(bestDirect, 'direct same-line') : null;
}

// ---------- commute computation ----------
// `dest` is EITHER a single {lat,lng,name} (legacy — behaviour unchanged) OR an array
// of convenient-place targets (from findConvenientPlaces). For a target set, computes
// commute to every target and keeps the best (fastest) one; the result also names
// which target won via `target`/`destName`.
async function computeCommute(listing, dest, precomputedDestStations, transportMode = 'transit') {
  const isMultiTarget = Array.isArray(dest);
  const targets = isMultiTarget ? dest : (dest ? [dest] : []);
  const from = { lat: listing.lat, lng: listing.lng };
  if (!listing.lat || !listing.lng) {
    return { error: 'Listing has no coordinates', totalMin: null, mode: transportMode };
  }
  if (!targets.length) {
    return { error: 'No commute target available', totalMin: null, mode: transportMode };
  }

  if (transportMode === 'car' || transportMode === 'walk') {
    const profile = transportMode === 'car' ? 'driving' : 'walking';
    let best = null;
    for (const t of targets) {
      const route = await osrmRoute(from, t, profile);
      if (route && (!best || route.minutes < best.route.minutes)) best = { target: t, route };
    }
    const route = best?.route || null;
    const target = best?.target || targets[0];
    return {
      mode: transportMode,
      [transportMode === 'car' ? 'drive' : 'walk']: route,
      totalMin: route ? route.minutes : null,
      distanceKm: route ? +(route.meters / 1000).toFixed(1) : null,
      listingLocation: from,
      destName: target.name,
      target: target.name
    };
  }

  // transit (default) — rail/MRT/LRT/BRT via nearby stations
  // A listing almost never arrives with `nearbyStations` pre-populated (nothing in the
  // gather pipeline sets it — only the old seed data ever did) — look it up lazily
  // here instead of silently treating every real listing as transit-unreachable.
  const originStations = listing.nearbyStations?.length
    ? listing.nearbyStations
    : await findNearbyStations(from.lat, from.lng, 1000);
  // Cache OSRM walk lookups by station identity — the direct-first pair chosen for
  // different targets often reuses the same nearest origin station.
  const walkCache = new Map();
  const cachedWalk = async (a, b) => {
    if (!b) return null;
    const key = `${b.name}@${b.lat},${b.lng}`;
    if (walkCache.has(key)) return walkCache.get(key);
    const w = await osrmWalk(a, b);
    walkCache.set(key, w);
    return w;
  };

  let best = null;
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    // Legacy single-dest callers pass `precomputedDestStations` as a flat station array
    // for that one target — use it as-is. Convenient-place targets (from
    // findConvenientPlaces) already ARE stations, so no further Overpass lookup is
    // needed; only a bare {lat,lng} target (e.g. car/walk-style dest with no station
    // info) falls back to a fresh findNearbyStations lookup.
    let destStations;
    if (!isMultiTarget && precomputedDestStations) {
      destStations = precomputedDestStations;
    } else if (isCountedMode(target.mode)) {
      destStations = [target];
    } else {
      destStations = await findNearbyStations(target.lat, target.lng, 1000);
    }

    const rail = estimateRailRide(originStations, destStations);
    if (!rail) continue;

    // Walk distances for the ACTUAL station pair the direct-first ranking picked
    // (not just the nearest station overall, which may differ from the chosen pair).
    const matchedOrigin = originStations.find(s => s.name === rail.fromStation) || originStations[0];
    const matchedDest = destStations.find(s => s.name === rail.toStation) || destStations[0];
    const walkToStation = await cachedWalk(from, matchedOrigin);
    const walkFromStation = await cachedWalk(target, matchedDest);
    const transferMin = rail.direct ? 0 : 8;

    let totalMin = null;
    let fullRail = rail;
    if (walkToStation && walkFromStation) {
      totalMin = Math.round(walkToStation.minutes + rail.rideMin + transferMin + walkFromStation.minutes + 6);
      fullRail = {
        ...rail,
        walkKm: +((walkToStation.meters + walkFromStation.meters) / 1000).toFixed(2),
        walkMin: walkToStation.minutes + walkFromStation.minutes,
        total: Math.round(rail.rideMin + transferMin + walkToStation.minutes + walkFromStation.minutes)
      };
    } else if (matchedOrigin && matchedDest) {
      const walkTo = { meters: matchedOrigin.distM ?? 0, minutes: Math.round((matchedOrigin.distM ?? 0) / 80) };
      const walkFrom = { meters: matchedDest.distM ?? 0, minutes: Math.round((matchedDest.distM ?? 0) / 80) };
      totalMin = Math.round(walkTo.minutes + rail.rideMin + transferMin + walkFrom.minutes + 6);
      fullRail = {
        ...rail,
        walkKm: +((walkTo.meters + walkFrom.meters) / 1000).toFixed(2),
        walkMin: walkTo.minutes + walkFrom.minutes,
        total: Math.round(rail.rideMin + transferMin + walkTo.minutes + walkFrom.minutes)
      };
    }

    if (totalMin != null && (!best || totalMin < best.totalMin)) {
      best = { target, destStations, walkToStation, walkFromStation, rail: fullRail, totalMin };
    }
  }

  if (!best) {
    return {
      mode: 'transit',
      originStations: originStations.map(s => ({ name: s.name, mode: s.mode, network: s.network, distM: s.distM })),
      totalMin: null,
      listingLocation: from,
      destName: targets[0].name,
      target: targets[0].name
    };
  }

  return {
    mode: 'transit',
    originStations: originStations.map(s => ({ name: s.name, mode: s.mode, network: s.network, distM: s.distM })),
    destStations: best.destStations.map(s => ({ name: s.name, mode: s.mode, network: s.network, distM: s.distM })),
    walkToStation: best.walkToStation, walkFromStation: best.walkFromStation, rail: best.rail,
    totalMin: best.totalMin,
    listingLocation: from,
    destName: best.target.name,
    target: best.target.name
  };
}

// in-process commute cache (10 min — process lifetime is short anyway; TTL not enforced, matches prior behavior)
const commuteCache = new Map();
function destKeyPart(dest) {
  if (Array.isArray(dest)) return dest.map(d => `${d.lat?.toFixed(4)},${d.lng?.toFixed(4)}`).join('|');
  return `${dest?.lat?.toFixed(4)},${dest?.lng?.toFixed(4)}`;
}
async function computeCommuteCached(listing, dest, precomputedDestStations, transportMode = 'transit') {
  const key = `${listing.id}:${destKeyPart(dest)}:${transportMode}`;
  if (commuteCache.has(key)) return commuteCache.get(key);
  const result = await computeCommute(listing, dest, precomputedDestStations, transportMode);
  commuteCache.set(key, result);
  return result;
}

// ---------- multi-destination commute (2+ people, different fixed destinations) ----------
// Unlike the `dest` array in computeCommute (a target SET where any one winning is
// fine — used for OSM-discovered convenient places), every entry here is a hard
// requirement: the listing's commute is computed to EACH destination independently,
// then combined so a listing central/accessible to ALL of them ranks best.
//
// Combined score = worst-case commute (max across destinations) — the point is
// finding a place that's fair to everyone, not one that's great for person A and
// terrible for person B just because A's commute pulls an average down. Sum is kept
// as a tiebreak between listings with the same worst-case commute.
// Pure: per-destination commute results → combined score. Exported separately so the
// worst-case/tiebreak math itself is unit-testable without hitting OSRM/Overpass.
function combineMultiDestCommutes(perDestination) {
  const minutes = perDestination.map(c => c.totalMin);
  const allResolved = minutes.length > 0 && minutes.every(m => typeof m === 'number');
  const combinedMin = allResolved ? Math.max(...minutes) : null;
  const sumMin = allResolved ? minutes.reduce((a, b) => a + b, 0) : null;
  return {
    combinedMin,
    sumMin,
    error: allResolved ? undefined : 'One or more destinations unreachable for this listing'
  };
}

async function computeCommuteMulti(listing, destinations, transportMode = 'transit') {
  if (!Array.isArray(destinations) || destinations.length < 2) {
    throw new Error('computeCommuteMulti needs 2+ destinations — use computeCommute for a single one');
  }
  const perDestination = await Promise.all(
    destinations.map(dest => computeCommuteCached(listing, dest, null, transportMode))
  );

  const { combinedMin, sumMin, error } = combineMultiDestCommutes(perDestination);

  return {
    mode: transportMode,
    perDestination: perDestination.map((c, i) => ({ ...c, destName: destinations[i].name || c.destName || c.target })),
    combinedMin,
    sumMin,
    totalMin: combinedMin, // so existing "sort/filter by commute.totalMin" callers work unchanged
    error
  };
}

const multiCommuteCache = new Map();
async function computeCommuteMultiCached(listing, destinations, transportMode = 'transit') {
  const key = `${listing.id}:${destKeyPart(destinations)}:${transportMode}`;
  if (multiCommuteCache.has(key)) return multiCommuteCache.get(key);
  const result = await computeCommuteMulti(listing, destinations, transportMode);
  multiCommuteCache.set(key, result);
  return result;
}

// ---------- fallback: recommend nearby transit-connected areas when destination is too far ----------
// Beyond this many minutes, a listing's commute is considered impractical for daily use.
const TOO_FAR_MIN = 60;
// When recommending alternative areas, only surface ones estimably reachable from the
// destination's convenient places within this many minutes (straight-line ride + buffer).
const NEARBY_AREA_MAX_MIN = 45;

// Pure ranking step (no network calls) — given the destination's convenient places and a
// candidate pool of stations (already fetched), estimate a rough ride time from the
// nearest same-network destination place to each candidate, drop candidates that don't
// share a network or exceed maxMinutes, and dedupe by station name keeping the best time.
// Exported separately from `recommendNearbyAreas` so the ranking math itself is testable
// without hitting Overpass.
function rankNearbyAreas(destPlaces, stations, { maxMinutes = NEARBY_AREA_MAX_MIN } = {}) {
  if (!Array.isArray(destPlaces) || !destPlaces.length || !Array.isArray(stations)) return [];
  const seenNames = new Set(destPlaces.map(p => (p.name || '').toLowerCase()));
  const byName = new Map();

  for (const s of stations) {
    const nameKey = (s.name || '').toLowerCase();
    if (!nameKey || seenNames.has(nameKey)) continue;

    let best = null;
    for (const p of destPlaces) {
      const net = sharedNetwork(p, s);
      if (!net) continue;
      const rideKm = (haversine(p, s) * 1.25) / 1000;
      const speed = RAIL_NETWORKS[net]?.speed_kmh || 35;
      const min = Math.round((rideKm / speed) * 60) + 5; // +5min headway/dwell buffer
      if (!best || min < best.min) best = { min, from: p.name, network: net };
    }
    if (!best || best.min > maxMinutes) continue;

    const cur = byName.get(nameKey);
    if (!cur || best.min < cur.estMinutesFromDest) {
      byName.set(nameKey, {
        name: s.name, lat: s.lat, lng: s.lng, mode: s.mode,
        network: best.network, estMinutesFromDest: best.min, viaStation: best.from
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.estMinutesFromDest - b.estMinutesFromDest).slice(0, 8);
}

/**
 * recommendNearbyAreas(destPlaces) — when a search comes back with everything too far
 * from the destination, this finds OTHER areas on the same rail line(s) as the
 * destination's convenient places that a user could realistically widen their search to.
 * Queries every distinct network among `destPlaces` for its full station list, then hands
 * off to `rankNearbyAreas` (pure) to estimate ride times and rank. Returns [] if the
 * destination has no rail network to fan out from (e.g. car/walk mode).
 */
async function recommendNearbyAreas(destPlaces, opts = {}) {
  if (!Array.isArray(destPlaces) || !destPlaces.length) return [];
  const networks = new Set();
  for (const p of destPlaces) for (const n of stationNetworks(p)) networks.add(n);
  if (!networks.size) return [];

  const elementsPerNetwork = await Promise.all(
    [...networks].map(net => rawStationQueryByLine(net, KLANG_VALLEY_BBOX))
  );
  const stations = elementsToStations(elementsPerNetwork.flat(), null);
  return rankNearbyAreas(destPlaces, stations, opts);
}

module.exports = {
  ruleMatchScore,
  scamCheck,
  llmMatchOne,
  findNearbyStations,
  findConvenientPlaces,
  computeCommute,
  computeCommuteCached,
  computeCommuteMulti,
  computeCommuteMultiCached,
  combineMultiDestCommutes,
  bandForListing,
  tierForArea,
  recommendNearbyAreas,
  TOO_FAR_MIN,
  NEARBY_AREA_MAX_MIN,
  // exported for pure unit testing (no network calls)
  haversine,
  computeInterchangePlaces,
  estimateRailRide,
  rankNearbyAreas,
  stationNetworks,
  sharedNetwork,
  elementsToStations,
};

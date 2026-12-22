/**
 * Compass — server.js (v2: agent-as-brain architecture)
 *
 * The agent GATHERS listings live from the web instead of relying on a static DB.
 * It reads each listing with the LLM, matches it against user expectations,
 * computes rail commute, and flags scams — all in real-time, with every step logged.
 *
 * Data that gets saved: searches, interactions, preferences (for collaborative filtering).
 * Data that does NOT get saved: stale listings (only a 30-min cache).
 *
 * Endpoints:
 *  GET  /api/health           — liveness + LLM/DB status
 *  GET  /api/config           — frontend config (LLM model name, no key)
 *  POST /api/geocode          — place name → lat/lng (Nominatim)
 *  POST /api/parse-intent     — free-text expectations → structured criteria (LLM + rules)
 *  POST /api/match            — full search: gather → match → commute → scam → rank
 *  POST /api/commute          — rail commute for one listing
 *  POST /api/scam-check       — scam detection for one listing
 *  POST /api/evaluate-listing — evaluate a listing against criteria
 *  POST /api/paste-listing    — evaluate a pasted URL/text (paste-a-listing mode)
 *  POST /api/interact         — log a user interaction (view/save/reject)
 *  GET  /api/activity         — recent agent activity (for the UI feed)
 *  GET  /api/history          — recent searches + saved listings
 *  GET  /api/stats            — aggregate stats
 */

const express = require('express');
const path = require('path');

// ---------- shared modules ----------
const { LLM_API_KEY, LLM_MODEL, BYOK_PROVIDERS, byokFromHeaders, withLLM, hasLLM, callLLM, safeParseJSON, createUsageTracker } = require('./lib/llm');
const logger = require('./lib/logger');
const prefs = require('./lib/preferences');
const { gatherListings, parsePastedListing } = require('./lib/search');
const { MIN_LISTINGS } = require("./lib/search");
const { ruleMatchScore, scamCheck, llmMatchOne, findNearbyStations, findConvenientPlaces, computeCommute, computeCommuteCached, computeCommuteMultiCached, recommendNearbyAreas, TOO_FAR_MIN } = require('./lib/evaluate');
const briefStore = require('./lib/brief');
const monitor = require('./lib/monitor');
const freshness = require('./lib/freshness');
const credentials = require('./lib/credentials');
const render = require('./lib/render');
const gtfs = require('./lib/gtfs');
const { KNOWN_SITES } = require('./lib/scrapers');

const app = express();
app.use(express.json({ limit: '2mb' }));
// BYOK: a visitor's own Gemini/Groq key (X-LLM-* headers) applies to this request only.
app.use((req, _res, next) => withLLM(byokFromHeaders(req.headers), next));

// ---------- CLI args (--port=XXXX or --port XXXX) ----------
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const m = a.match(/^--port=(.+)$/);
  if (m) process.env.PORT = m[1];
  else if (a === '--port' && process.argv[i + 1]) { process.env.PORT = process.argv[++i]; }
}
const PORT = process.env.PORT || 3000;
// How many rule-scored candidates make it to commute/scam scoring + the results list.
// Was 10 — raised so a search surfaces more options, not just the narrowest top slice
// (LLM-enrichment stays capped at 3 regardless, so this doesn't raise LLM cost).
const RESULTS_CAP = 20;

// ---------- logging middleware ----------
app.use((req, _res, next) => {
  if (req.path.startsWith('/api/')) {
    logger.info('api', `${req.method} ${req.path}`, {
      ip: req.ip,
      bodyKeys: Object.keys(req.body || {})
    });
  }
  next();
});

// ---------- helpers ----------
const stripEmpty = (o) => {
  const r = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    r[k] = v;
  }
  return r;
};

// ---------- rule-based expectation parser ----------
function ruleParseExpectations(text) {
  const t = (text || '').toLowerCase();
  const out = {
    roomType: null, bathroom: null, electric: null, window: null, ac: null,
    furnished: null, parking: null, pax: null, cooking: null, gender: null, diet: null,
    musts: [], avoids: []
  };
  if (/\bmaster\b/.test(t)) out.roomType = 'master';
  else if (/\b(middle|medium)\b/.test(t)) out.roomType = 'middle';
  else if (/\b(small|tiny|single room)\b/.test(t)) out.roomType = 'small';

  if (/(no shared|dont want shared|don't want shared|avoid shared|dont share|don't share|no sharing)/.test(t)) { out.bathroom = 'attached'; out.avoids.push('shared bathroom'); }
  else if (/(attached|own bathroom|private bathroom|ensuite|en-suite)/.test(t)) out.bathroom = 'attached';
  else if (/(shared bathroom|share bathroom|common bathroom)/.test(t)) out.bathroom = 'shared';

  if (/metered electric|sub meter|pay own electric|own electric/.test(t)) out.electric = 'metered';
  if (/(flat rate|all in|all-in|include utilit)/.test(t)) out.electric = 'flat_rate';

  if (/(no window|without window|windowless|no natural light|dark room)/.test(t)) { out.window = false; out.avoids.push('window'); }
  else if (/(window|natural light|sunlight|bright room)/.test(t)) out.window = true;

  if (/(aircond|air cond|air-con|aircon|ac\b)/.test(t)) out.ac = true;
  if (/(no aircond|without aircond|no ac|no air)/.test(t)) out.ac = false;

  if (/(unfurnished|empty room)/.test(t)) out.furnished = false;
  if (/(furnished|fully furnished|come with bed|come with furniture)/.test(t)) out.furnished = true;
  if (/parking/.test(t)) out.parking = true;

  const paxMatch = t.match(/(\d+)\s*(?:pax|people|person|guys?|adults?)/);
  if (paxMatch) out.pax = parseInt(paxMatch[1], 10);

  if (/(no cooking|cannot cook|no heavy cooking)/.test(t)) out.cooking = false;
  if (/cooking allowed|can cook|allow cook/.test(t)) out.cooking = true;
  if (/(female only|ladies only|girls? only|working ladies)/.test(t)) out.gender = 'female';
  if (/(male only|men only|guys? only|working gentlemen)/.test(t)) out.gender = 'male';
  if (/(halal|muslim|no pork|no alcohol|qibla)/.test(t)) out.diet = 'halal';
  if (/(vegetarian|veg only)/.test(t)) out.diet = 'vegetarian';

  const mustPatterns = [/must have ([^.,;\n]+)/g, /need ([^.,;\n]+)/g, /want ([^.,;\n]+)/g, /prefer ([^.,;\n]+)/g, /looking for ([^.,;\n]+)/g];
  const noiseRe = /^(shared bathroom|metered electric|flat rate|aircond|air cond|air-con|aircon|ac\b|window|master room|middle room|small room|furnished|unfurnished|parking|the|a|an|to|room|it|that|this)\b/i;
  const cleanLah = (s) => s.replace(/\blah\b/gi, '').replace(/\s+/g, ' ').trim();
  for (const re of mustPatterns) {
    let m; while ((m = re.exec(t)) !== null) {
      const v = cleanLah(m[1].trim());
      if (v && v.length >= 3 && v.length < 80 && !noiseRe.test(v)) out.musts.push(v);
    }
  }
  const avoidPatterns = [/no ([^.,;\n]+)/g, /avoid ([^.,;\n]+)/g, /don't want ([^.,;\n]+)/g, /dont want ([^.,;\n]+)/g];
  for (const re of avoidPatterns) {
    let m; while ((m = re.exec(t)) !== null) {
      const v = cleanLah(m[1].trim());
      if (v && v.length >= 3 && v.length < 80 && !noiseRe.test(v) && !/^(a|an|the|problem|issue)\b/i.test(v)) out.avoids.push(v);
    }
  }
  out.musts = [...new Set(out.musts)].slice(0, 8);
  out.avoids = [...new Set(out.avoids)].filter(v => !/(shared bathroom|window)/.test(v)).slice(0, 8);
  return out;
}

// ---------- LLM expectation parser ----------
// `usageTracker` (optional, lib/llm.js createUsageTracker()) records this call's
// token usage under callType 'parse_expectations' for the per-search total.
async function parseExpectations(text, base = {}, usageTracker = null) {
  if (!text || text.trim().length < 3) return { ...ruleParseExpectations(''), ...base };
  const ruleParsed = ruleParseExpectations(text);
  const merged = { ...ruleParsed, ...stripEmpty(base) };
  if (!hasLLM()) return merged;

  const sys = `You are an assistant that extracts structured rental-room criteria from a Malaysian user's free-text request.
Return ONLY a JSON object with these keys (omit a key if unknown, never invent):
roomType: "master" | "middle" | "small"
bathroom: "attached" | "shared"
electric: "metered" | "flat_rate"
window: true | false
ac: true | false
furnished: true | false
parking: true | false
pax: number
cooking: true | false
gender: "female" | "male"
diet: "halal" | "vegetarian"
musts: string[] short concrete requirements
avoids: string[] things to avoid
Malaysian context: "master room" = bedroom with attached bathroom; "metered electric" = pay own TNB sub-meter; ignore Linglish filler like "lah".`;

  try {
    const { content, usage } = await logger.timed('llm', 'parse-intent', () => callLLM([
      { role: 'system', content: sys },
      { role: 'user', content: `Free text: """${text}"""\n\nKnown base fields: ${JSON.stringify(base)}` }
    ], { json: true }));
    if (usageTracker) usageTracker.add('parse_expectations', usage);
    if (content) {
      const obj = safeParseJSON(content);
      if (obj) return { ...merged, ...stripEmpty(obj) };
    }
  } catch (e) {
    logger.warn('llm', `parse-intent failed, using rules: ${e.message}`);
  }
  return merged;
}

// ---------- API routes ----------
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    llm: LLM_API_KEY ? { configured: true, model: LLM_MODEL } : { configured: false },
    db: prefs.db?.open ? 'connected' : 'closed',
    version: '2.0'
  });
});

app.get('/api/config', (_req, res) => {
  res.json({
    llmModel: LLM_MODEL || null,
    llmConfigured: !!LLM_API_KEY,
    byokProviders: Object.fromEntries(Object.entries(BYOK_PROVIDERS).map(([k, v]) => [k, { defaultModel: v.defaultModel }])),
    tavilyConfigured: !!process.env.TAVILY_API_KEY,
  });
});

// Geocode
app.post('/api/geocode', async (req, res) => {
  const q = (req.body?.q || '').trim();
  if (!q) return res.status(400).json({ error: 'q required' });
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=3&countrycodes=my&q=${encodeURIComponent(q + ', Malaysia')}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Compass/1.0 room-finder' } });
    const data = await r.json();
    if (data?.length) {
      const top = data[0];
      logger.info('api', `Geocoded "${q}" → ${top.lat},${top.lon}`);
      return res.json({ lat: parseFloat(top.lat), lng: parseFloat(top.lon), display: top.display_name, all: data.map(d => ({ lat: d.lat, lng: d.lon, display: d.display_name })) });
    }
    res.status(404).json({ error: 'not found' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Parse free-text expectations
app.post('/api/parse-intent', async (req, res) => {
  const { text, base } = req.body || {};
  try {
    const out = await parseExpectations(text, base || {});
    res.json({ criteria: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared search pipeline: gather → match → commute → scam → rank.
// Used by both the SSE path and the plain-JSON path below so the two can never drift.
async function runMatch({ destination, destinations, area, line, budget, pax, freeText, transportMode }) {
  const budgetNum = budget ? Number(budget) : null;
  const paxNum = pax ? Number(pax) : null;
  const usageTracker = createUsageTracker(); // accumulates token usage across every LLM call in this search

  // Multi-destination mode (2+ people, different fixed destinations) — e.g. two
  // partners commuting to different offices. `destinations` is a list of HARD
  // requirements (every listing gets scored against every one of them), distinct
  // from the single optional `destination` below which just anchors OSM discovery.
  const isMultiDest = Array.isArray(destinations) && destinations.length >= 2;
  if (isMultiDest && !destination) {
    // Only a fallback identity for logging/response — NOT used to drive the search
    // query (a synthetic "midpoint of A & B" string is a useless search term; see
    // centralAreas below, which gives real named places instead).
    destination = {
      lat: destinations.reduce((s, d) => s + d.lat, 0) / destinations.length,
      lng: destinations.reduce((s, d) => s + d.lng, 0) / destinations.length,
      name: `midpoint of ${destinations.map(d => d.name || 'a destination').join(' & ')}`
    };
  }

  // 1) parse free text
  logger.info('match', 'Parsing expectations…');
  const criteria = await parseExpectations(freeText || '', { budget: budgetNum, pax: paxNum, transportMode }, usageTracker);

  // 1b) DISCOVER convenient places / central areas. These become the commute/search
  // targets instead of requiring the user's hard-input destination.
  //
  // Multi-destination: computed here (not just for display later) from the real GTFS
  // timetable graph (gtfs.recommendCentralAreas — see lib/gtfs.js), NOT via OSM/
  // Overpass around a synthetic midpoint coordinate. Two reasons: (1) "central to
  // BOTH destinations" isn't the same concept as "interchanges near this one point",
  // and using it means the actual listing search (buildSearchQuery in lib/search.js)
  // targets real neighbourhood names like "Asia Jaya" instead of a useless "near
  // midpoint of KLCC & Subang Jaya" query string — this is what was producing only
  // 1-2 results for multi-dest searches. (2) Zero Overpass dependency, so it still
  // works when the OSM mirrors are down (OSM-based discovery below does not).
  let places = [];
  let centralAreas = [];
  if (isMultiDest) {
    try {
      centralAreas = gtfs.recommendCentralAreas(destinations);
    } catch (e) {
      logger.warn('commute', `recommendCentralAreas failed: ${e.message}`);
    }
    places = centralAreas.map(a => ({ name: a.name, lat: a.lat, lng: a.lng, mode: 'transit', lines: [], interchange: false, distM: null }));
    if (places.length) {
      logger.info('commute', `${places.length} central area(s) fair to all ${destinations.length} destinations driving the search: ${places.slice(0, 5).map(p => `${p.name}`).join(', ')}`);
    } else {
      // No central areas found at all — the synthetic "midpoint of A & B" name is a
      // useless search term (that's the exact bug this whole block exists to avoid);
      // fall back to the first real destination's name instead, at least a real place.
      logger.warn('commute', `No central-area suggestions found (destinations off the rail network, or GTFS graph unavailable) — falling back to "${destinations[0].name || 'first destination'}" as the search anchor`);
      destination = { ...destination, name: destinations[0].name || destination.name };
    }
  } else {
    const discoveryDesc = destination
      ? `near ${destination.name || `${destination.lat.toFixed(4)},${destination.lng.toFixed(4)}`}`
      : line ? `on the ${line} line`
      : area ? `in ${area}`
      : 'across the Klang Valley';
    logger.info('commute', `Querying OSM for convenient places ${discoveryDesc}…`);
    try {
      places = await logger.timed('commute', 'find-convenient-places', () =>
        findConvenientPlaces({ transportMode, dest: destination, area, line })
      );
    } catch (e) {
      logger.warn('commute', `Convenient-place discovery failed: ${e.message}`);
    }
    if (places.length) {
      const summary = places.slice(0, 6)
        .map(p => `${p.name}${p.interchange ? ` (interchange, ${p.lines.length} lines)` : p.mode ? ` (${p.mode})` : ''}`)
        .join(', ');
      logger.info('commute', `Discovered ${places.length} convenient place${places.length === 1 ? '' : 's'}: ${summary}`);
    } else {
      logger.warn('commute', `No convenient places discovered ${discoveryDesc}`);
    }
  }

  // 2) GATHER listings (live web search + LLM extraction, or cache, or seed fallback)
  logger.info('match', 'Gathering listings…');
  let { listings, source, authPrompts, cacheHit, cacheAgeMinutes, staleExcluded, removedExcluded } = await logger.timed('search', 'gather-listings', () =>
    gatherListings({ destination, budget: budgetNum, pax: paxNum, freeText, area, line, transportMode, places }, prefs, usageTracker)
  );
  logger.info('match', `Gathered ${listings.length} listings (source: ${source}${cacheHit ? `, similarity cache hit — ${cacheAgeMinutes}min old` : ''})`);

  // Convenient places found in step 1b already ARE the commute targets (for transit,
  // they're stations themselves; for car/walk, the dest/area centroid) — computeCommute
  // picks the nearest/best target per listing. Falls back to the hard destination alone
  // if OSM discovery came back empty (e.g. all Overpass mirrors down).
  const commuteTargets = places.length ? places : (destination ? [destination] : []);

  // 3-6) filter by budget/pax, rule-score, cap, LLM-enrich top 3, compute commute+scam.
  // Pulled into a helper (rather than run once inline) so step 6c below can re-run the
  // exact same pipeline against a widened listing pool without duplicating it.
  async function scoreAndRank(pool) {
    let cands = pool.filter(l => {
      if (budgetNum && l.price && l.price > budgetNum) return false;
      if (paxNum && l.pax && l.pax < paxNum) return false;
      return true;
    });
    if (!cands.length) cands = pool; // if filters wipe everything, show all

    logger.info('match', `Rule-scoring ${cands.length} candidates…`);
    const scored = cands.map(l => {
      const rule = ruleMatchScore(criteria, l);
      return { listing: l, match: rule, rule, llm: null };
    });

    const sorted = scored.sort((a, b) => b.match.score - a.match.score);
    const top = sorted.filter(s => s.match.score > 0).slice(0, RESULTS_CAP);
    const results = top.length ? top : sorted.slice(0, 12);

    // LLM-enrich only top 3 (parallel) — keeps search fast even with slow LLM
    if (hasLLM() && results.length) {
      logger.info('match', `LLM-enriching top ${Math.min(3, results.length)} results…`);
      await Promise.all(results.slice(0, 3).map(async (s) => {
        const llm = await llmMatchOne(criteria, s.listing, usageTracker);
        if (llm && typeof llm.score === 'number') {
          s.llm = llm;
          s.match = {
            score: Math.round((s.rule.score + llm.score) / 2),
            reasons: [...new Set([...(llm.reasons || []), ...(s.rule.reasons || [])])].slice(0, 8),
            meets: llm.meets
          };
        }
      }));
    }

    // Multi-destination mode bypasses the convenient-place target SET entirely — every
    // one of `destinations` is a hard requirement, computed independently per listing
    // (see computeCommuteMulti), not a "closest one wins" target pool.
    logger.info('match', isMultiDest
      ? `Computing ${transportMode} commute (${destinations.length} destinations) + scam for ${results.length} listings…`
      : `Computing ${transportMode} commute + scam for ${results.length} listings against ${commuteTargets.length} target(s)…`);
    // Listings gathered via the generic path often arrive without coordinates (only the
    // site scrapers / JSON-LD carry geo). Without lat/lng every commute comes back
    // "Listing has no coordinates" and the user has nothing to act on — geocode them
    // (Nominatim, area/title text) before commuting. 1 req/s to stay inside Nominatim's
    // usage policy; geocode top candidates only.
    const toGeocode = results.filter(s => s.listing && !s.listing.lat && (s.listing.area || s.listing.title)).slice(0, 10);
    if (toGeocode.length) {
      logger.info('match', `Geocoding ${toGeocode.length} listing(s) without coordinates…`);
      for (const s of toGeocode) {
        await new Promise(res => setTimeout(res, 1100)); // Nominatim usage policy: max 1 req/s
        try {
          const q = encodeURIComponent(`${s.listing.area || s.listing.title}, Malaysia`);
          const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=my&q=${q}`, { headers: { 'User-Agent': 'Compass/1.0 room-finder' }, signal: AbortSignal.timeout(8000) });
          const data = await r.json();
          if (data?.length) {
            s.listing.lat = parseFloat(data[0].lat);
            s.listing.lng = parseFloat(data[0].lon);
            s.listing.geocoded = true; // coarse (area-level, not the exact unit) — good enough for commute
            logger.info('match', `Geocoded "${(s.listing.area || s.listing.title).slice(0, 60)}" → ${s.listing.lat},${s.listing.lng}`);
          }
        } catch (e) { logger.warn('match', `Geocode failed for a listing: ${e.message}`); }
      }
    }
    await Promise.all(results.map(async (s) => {
      try {
        s.commute = isMultiDest
          ? await computeCommuteMultiCached(s.listing, destinations, transportMode)
          : commuteTargets.length
            ? await computeCommuteCached(s.listing, commuteTargets, null, transportMode)
            : { error: 'No commute target available', totalMin: null, mode: transportMode };
      } catch (e) { s.commute = { error: e.message }; }
      s.scam = scamCheck(s.listing);
    }));

    // For multi-destination, commute (fairness across everyone) is the primary thing
    // a user is asking this feature for — re-rank by combined commute (worst-case
    // across destinations, sum as tiebreak) rather than leaving the match-score
    // order in place. Unreachable listings (totalMin null) sink to the bottom.
    if (isMultiDest) {
      results.sort((a, b) => {
        const am = a.commute?.totalMin, bm = b.commute?.totalMin;
        if (am == null && bm == null) return 0;
        if (am == null) return 1;
        if (bm == null) return -1;
        if (am !== bm) return am - bm;
        return (a.commute?.sumMin ?? Infinity) - (b.commute?.sumMin ?? Infinity);
      });
    }
    return { candidates: cands, results };
  }

  let { candidates, results: finalResults } = await scoreAndRank(listings);

  // (centralAreas already computed in step 1b — reused here for the response payload
  // and to drive the search query, see the comment there.)

  // 6b) if every result's commute is impractically long (or none could be computed),
  // the destination itself is likely too far from where rooms are gathering — suggest
  // other areas on the SAME rail line(s) as the destination instead of just returning a
  // page of "1h20min commute" results the user will reject anyway.
  let recommendedAreas = [];
  let autoIncludedAreas = [];
  const commuteMinutesOf = (rs) => rs.map(s => s.commute?.totalMin).filter(n => typeof n === 'number');
  const tooFar = transportMode === 'transit' && commuteTargets.length > 0 &&
    (commuteMinutesOf(finalResults).length === 0 || commuteMinutesOf(finalResults).every(m => m > TOO_FAR_MIN));
  if (tooFar) {
    logger.info('commute', `All results ≥${TOO_FAR_MIN}min from destination — looking for nearby transit-connected areas…`);
    try {
      recommendedAreas = await logger.timed('commute', 'recommend-nearby-areas', () =>
        recommendNearbyAreas(commuteTargets)
      );
      if (recommendedAreas.length) {
        logger.info('commute', `Suggesting ${recommendedAreas.length} nearby area(s): ${recommendedAreas.slice(0, 5).map(a => a.name).join(', ')}`);
      }
    } catch (e) {
      logger.warn('commute', `recommendNearbyAreas failed: ${e.message}`);
    }

    // 6c) a SHORT suggestion list (<5 areas) means the destination is just narrowly
    // off from where rooms actually cluster — auto-widen the search to pull those
    // areas' listings straight in, instead of making the user click a chip and
    // re-search from scratch. A long list (>=5) means the destination is broadly
    // disconnected from the rental market, so leave that case to the manual banner
    // (auto-merging 5+ areas' worth of listings would swamp results with rooms far
    // from what the user actually asked for).
    // Widen when the area suggestions warrant it OR when the gather floor (MIN_LISTINGS)
    // wasn't met — more stations with transfers means nearby areas along the same rail
    // lines are reasonable commutes, not off-limit.
    if ((recommendedAreas.length > 0 && recommendedAreas.length < 5) || finalResults.length < MIN_LISTINGS) {
      logger.info('commute', `Auto-widening search to ${recommendedAreas.length} nearby area(s): ${recommendedAreas.map(a => a.name).join(', ')}`);
      const extraByArea = await Promise.all(recommendedAreas.slice(0, 3).map(a =>
        // widen areas use the cheap pipeline only — a full agentic run per area would
        // multiply the whole search by 4× (found in the JY-09 wide-sweep test)
        gatherListings({ destination, budget: budgetNum, pax: paxNum, freeText, area: a.name, transportMode, places }, prefs, usageTracker, { skipAgentic: true, variantBudgetMs: 90000 })
          .then(r => r.listings)
          .catch(e => { logger.warn('search', `Auto-widen gather failed for ${a.name}: ${e.message}`); return []; })
      ));
      const seenUrls = new Set(listings.map(l => l.sourceUrl).filter(Boolean));
      const extraListings = extraByArea.flat().filter(l => l.sourceUrl && !seenUrls.has(l.sourceUrl) && seenUrls.add(l.sourceUrl));
      if (extraListings.length) {
        listings = [...listings, ...extraListings];
        ({ candidates, results: finalResults } = await scoreAndRank(listings));
        autoIncludedAreas = recommendedAreas;
        recommendedAreas = []; // already merged in — no manual chip needed
        logger.info('commute', `Auto-included ${extraListings.length} listing(s) from nearby areas — ${finalResults.length} result(s) now`);
      }
    }
  }

  // 7) token usage — emitted as a log entry (streamed to SSE as a "step" before
  // the "result" event, same as every other logger call in this function) then
  // logged to the DB once we have a searchId to attach it to.
  const { totalTokens, promptTokens, completionTokens } = usageTracker.totals;
  if (totalTokens) {
    logger.info('llm', `💰 ${totalTokens.toLocaleString()} tokens used (${promptTokens.toLocaleString()} prompt / ${completionTokens.toLocaleString()} completion)`);
  }

  // 8) log the search
  const searchId = prefs.logSearch({
    destination: destination?.name || area || line || (places[0]?.name ?? null),
    destLat: destination?.lat ?? null,
    destLng: destination?.lng ?? null,
    budget: budgetNum,
    pax: paxNum,
    transportMode,
    freeText: freeText || null,
    parsedCriteria: criteria,
    resultsCount: finalResults.length,
    source,
    promptTokens,
    completionTokens,
    totalTokens
  });
  for (const call of usageTracker.calls) {
    prefs.logLlmUsage(searchId, call.callType, call);
  }

  logger.info('match', `Search complete: ${finalResults.length} results (source: ${source}, searchId: ${searchId})`);

  return {
    criteria,
    destination: destination || null,
    destinations: destinations || null,
    convenientPlaces: places,
    source,
    cacheHit: !!cacheHit,
    cacheAgeMinutes: cacheHit ? cacheAgeMinutes : null,
    staleExcluded: staleExcluded || 0,
    removedExcluded: removedExcluded || 0,
    results: finalResults.map(s => ({
      listing: s.listing,
      matchScore: s.match.score,
      matchReasons: s.match.reasons,
      meets: s.match.meets !== false,
      llmUsed: !!s.llm,
      commute: s.commute,
      scam: s.scam
    })),
    totalCandidates: candidates.length,
    searchId,
    authPrompts: authPrompts || [],
    recommendedAreas,
    autoIncludedAreas,
    centralAreas,
    tokenUsage: { promptTokens, completionTokens, totalTokens }
  };
}

// Full search: gather → match → commute → scam → rank.
// SSE (Accept: text/event-stream) streams each progress step live, then a final
// "result" event with the exact same payload shape the plain-JSON path returns.
app.post('/api/match', async (req, res) => {
  const { destination, destinations, area, line, budget, pax, freeText } = req.body || {};
  // destination is now OPTIONAL — OSM (via findConvenientPlaces) discovers the
  // commute/search targets instead. Existing hard-destination callers are unaffected
  // (destination, if sent, still requires {lat,lng} and still anchors discovery).
  if (destination && !destination.lat) return res.status(400).json({ error: 'destination, if provided, requires {lat,lng}' });
  // destinations (plural) — 2+ hard, independent destinations (e.g. two people's
  // offices); every listing is scored against ALL of them, see computeCommuteMulti.
  // A single-element `destinations` array is treated as the legacy `destination`.
  if (destinations != null) {
    if (!Array.isArray(destinations) || destinations.some(d => !d || typeof d.lat !== 'number' || typeof d.lng !== 'number')) {
      return res.status(400).json({ error: 'destinations, if provided, must be an array of {lat,lng}' });
    }
  }
  if (!destination && !(destinations?.length) && !area && !line && req.body?.transportMode == null) {
    return res.status(400).json({ error: 'Provide at least one of: destination {lat,lng}, destinations [{lat,lng}], area, line, or transportMode' });
  }
  // 'rail' kept as a legacy alias for 'transit'
  const rawMode = req.body?.transportMode;
  const transportMode = ['car', 'walk'].includes(rawMode) ? rawMode : 'transit';

  const wantsSSE = (req.headers.accept || '').includes('text/event-stream');

  if (!wantsSSE) {
    try {
      const payload = await runMatch({ destination, destinations, area, line, budget, pax, freeText, transportMode });
      res.json(payload);
    } catch (e) {
      logger.error('match', `Search failed: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
    return;
  }

  // ---- SSE path ----
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client went away mid-stream */ }
  };

  const STREAM_CATEGORIES = new Set(['search', 'match', 'llm', 'commute', 'scam']);
  const unsubscribe = logger.onEntry((entry) => {
    if (!STREAM_CATEGORIES.has(entry.category)) return;
    send('step', { ts: entry.ts, level: entry.level, category: entry.category, message: entry.message });
  });

  // NOTE: listen on the *response* socket closing, not `req` — Express's request
  // stream closes as soon as the (already-parsed) JSON body is fully read, which
  // happens almost immediately and is NOT the same as the client disconnecting.
  // Using req.on('close') here would unsubscribe within milliseconds and silently
  // kill live streaming for the rest of the search.
  res.on('close', unsubscribe);

  try {
    const payload = await runMatch({ destination, destinations, area, line, budget, pax, freeText, transportMode });
    send('result', payload);
  } catch (e) {
    logger.error('match', `Search failed: ${e.message}`);
    send('error', { error: e.message });
  } finally {
    unsubscribe();
    res.end();
  }
});

// Commute for one listing
app.post('/api/commute', async (req, res) => {
  const { fromLat, fromLng, toLat, toLng, destName, listing } = req.body || {};
  if ([fromLat, fromLng, toLat, toLng].some(v => v == null)) return res.status(400).json({ error: 'fromLat/fromLng/toLat/toLng required' });
  try {
    const destStations = await findNearbyStations(toLat, toLng, 1000);
    const result = await computeCommute(
      { lat: fromLat, lng: fromLng, nearbyStations: listing?.nearbyStations || [], id: listing?.id || 'adhoc' },
      { lat: toLat, lng: toLng, name: destName },
      destStations
    );
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Scam check
app.post('/api/scam-check', (req, res) => {
  const { listing } = req.body || {};
  if (!listing) return res.status(400).json({ error: 'listing required' });
  res.json(scamCheck(listing));
});

// Evaluate a listing against criteria
app.post('/api/evaluate-listing', async (req, res) => {
  const { listing, criteria } = req.body || {};
  if (!listing) return res.status(400).json({ error: 'listing required' });
  const rule = ruleMatchScore(criteria || {}, listing);
  let llm = null;
  if (hasLLM()) llm = await llmMatchOne(criteria || {}, listing);
  res.json({ ...(llm || rule), rule, llmUsed: !!llm });
});

// Paste-a-listing mode
app.post('/api/paste-listing', async (req, res) => {
  const { text, destination, criteria } = req.body || {};
  if (!text) return res.status(400).json({ error: 'text or URL required' });
  try {
    logger.info('paste', `Evaluating pasted listing (${text.length} chars)…`);
    const { listing, error, authPrompt } = await logger.timed('paste', 'parse-pasted-listing', () =>
      parsePastedListing(text)
    );
    if (error) return res.status(400).json({ error, authPrompt });

    // evaluate against criteria if provided
    let match = null, scam = null, commute = null;
    if (listing) {
      if (criteria) match = hasLLM() ? (await llmMatchOne(criteria, listing)) || ruleMatchScore(criteria, listing) : ruleMatchScore(criteria, listing);
      scam = scamCheck(listing);
      if (destination?.lat && listing.lat && listing.lng) {
        const destStations = await findNearbyStations(destination.lat, destination.lng, 1000);
        commute = await computeCommute(listing, destination, destStations);
      }
    }

    prefs.logInteraction({
      listingId: listing?.id,
      listingTitle: listing?.title,
      listingArea: listing?.area,
      listingPrice: listing?.price,
      listingUrl: listing?.sourceUrl,
      action: 'paste',
      matchScore: match?.score,
      scamVerdict: scam?.verdict,
    });

    res.json({ listing, match, scam, commute });
  } catch (e) {
    logger.error('paste', `Failed: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// Log a user interaction (view/save/reject)
app.post('/api/interact', (req, res) => {
  const { listingId, listingTitle, listingArea, listingPrice, listingUrl, action, matchScore, commuteMin, scamVerdict } = req.body || {};
  if (!action) return res.status(400).json({ error: 'action required' });
  prefs.logInteraction({ listingId, listingTitle, listingArea, listingPrice, listingUrl, action, matchScore, commuteMin, scamVerdict });
  logger.info('api', `Interaction logged: ${action} on ${listingTitle || listingId}`);
  res.json({ ok: true });
});

// Agent activity feed (for the UI)
app.get('/api/activity', (req, res) => {
  const since = parseInt(req.query.since || '0', 10);
  res.json({ events: logger.activity(since, 50) });
});

// ---------- site logins (per-site cookies for auth-aware scraping) ----------
// Cookie values NEVER appear in any response or log line — only site + updatedAt.
// Shows KNOWN_SITES (pre-known) plus discovered_sites (any site the agent hit
// and got blocked on that wasn't already known) — so the user can add cookies
// for anything Compass has actually encountered, not just the built-in list.
app.get('/api/credentials', (_req, res) => {
  const saved = new Map(credentials.listSites().map(s => [s.site, s]));
  const discovered = prefs.listDiscoveredSites()
    .filter(d => !KNOWN_SITES.some(s => s.key === d.siteKey))
    .map(d => ({ key: d.siteKey, label: d.label, hasScraper: false, note: d.reason ? `Auto-discovered — ${d.reason}` : 'Auto-discovered', discovered: true }));
  const allSites = [...KNOWN_SITES, ...discovered];
  res.json({
    sites: allSites.map(s => {
      const rec = saved.get(s.key);
      return {
        site: s.key,
        label: s.label,
        hasScraper: s.hasScraper,
        note: s.note || null,
        discovered: !!s.discovered,
        hasCookie: !!rec,
        ua: rec?.ua || null,
        updatedAt: rec?.updatedAt || null,
        possiblyExpired: rec?.possiblyExpired || false,
        lastCheckedAt: rec?.lastCheckedAt || null
      };
    })
  });
});

app.post('/api/credentials', (req, res) => {
  const { site, cookie, ua } = req.body || {};
  if (!site || !cookie) return res.status(400).json({ error: 'site and cookie are required' });
  try {
    credentials.setCookie(site, cookie, ua);
    logger.info('api', `Site login saved for ${site}${ua ? ' (with UA)' : ' (no UA — cf_clearance may still be rejected)'}`); // never log the cookie value itself
    res.json({ ok: true, site });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/credentials/:site', (req, res) => {
  credentials.deleteCookie(req.params.site);
  logger.info('api', `Site login cleared for ${req.params.site}`);
  res.json({ ok: true });
});

// ---------- login handoff (headed-browser login → capture cookies) ----------
// Non-tech alternative to the paste-cookie flow: open a real, visible browser
// window, let the user log in / pass a Cloudflare check normally, then capture
// whatever cookies + UA that session ends up with. Sessions are held in memory
// only (never persisted) between the "open" and "capture" calls.
const SITE_HOMEPAGES = {
  iproperty: 'https://www.iproperty.com.my/',
  propertyguru: 'https://www.propertyguru.com.my/',
  carousell: 'https://www.carousell.com.my/',
  edgeprop: 'https://www.edgeprop.my/',
  roomgrabs: 'https://roomgrabs.com/',
  mudah: 'https://www.mudah.my/',
  facebook: 'https://www.facebook.com/marketplace/'
};
function homepageForSite(site) {
  if (SITE_HOMEPAGES[site]) return SITE_HOMEPAGES[site];
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(site)) return `https://${site}/`; // discovered sites are keyed by bare hostname
  return null;
}

const loginHandoffSessions = new Map(); // site -> { browser, context, page, timer }
const LOGIN_HANDOFF_TIMEOUT_MS = 10 * 60 * 1000; // auto-close an abandoned window after 10 min

// `session.handled` guards against the browser's 'disconnected' event (fired on
// EVERY close, ours included) re-running the auto-persist logic below after we've
// already dealt with the session through some other path (timeout, replaced by a
// fresh login-handoff call, or an explicit /capture).
function closeHandoffSession(site) {
  const session = loginHandoffSessions.get(site);
  if (!session) return;
  session.handled = true;
  clearTimeout(session.timer);
  clearInterval(session.pollTimer);
  loginHandoffSessions.delete(site);
  session.browser.close().catch(() => {});
}

function persistSnapshot(site, session, logPrefix) {
  if (!session.lastCookies?.length) return false;
  const cookieString = session.lastCookies.map(c => `${c.name}=${c.value}`).join('; ');
  credentials.setCookie(site, cookieString, session.lastUA || null);
  logger.info('api', `${logPrefix} ${session.lastCookies.length} cookies for ${site}${session.lastUA ? ' + UA' : ' (no UA)'}`); // never log cookie values
  return true;
}

app.post('/api/credentials/:site/login-handoff', async (req, res) => {
  const { site } = req.params;
  const startUrl = homepageForSite(site);
  if (!startUrl) return res.status(400).json({ error: `Don't know a homepage URL for "${site}" — use the paste-cookie flow below instead.` });

  closeHandoffSession(site); // replace any stale/abandoned window left open for this site
  const session = await render.launchHeaded(startUrl);
  if (!session) {
    return res.json({
      ok: false, fallback: true,
      reason: 'Headed browser window unavailable here (no display, or Playwright not installed) — use the paste-cookie + UA flow below instead.'
    });
  }
  const timer = setTimeout(() => {
    logger.warn('api', `Login handoff for ${site} timed out after ${LOGIN_HANDOFF_TIMEOUT_MS / 60000}min — closing window`);
    closeHandoffSession(site);
  }, LOGIN_HANDOFF_TIMEOUT_MS);

  const fullSession = { ...session, timer, handled: false, lastCookies: null, lastUA: null };

  // Snapshot cookies + UA every few seconds while the window is open, so whatever
  // the user last had is ready the instant they're done — no need to time a manual
  // "Capture cookies" click. Best-effort: a mid-navigation failure here just skips
  // this tick, the next poll (or the disconnect handler) picks up the latest state.
  fullSession.pollTimer = setInterval(async () => {
    try {
      const cookies = await session.context.cookies();
      if (cookies.length) fullSession.lastCookies = cookies;
      fullSession.lastUA = await session.page.evaluate(() => navigator.userAgent);
    } catch { /* window navigating/closing — next poll or disconnect handler will catch it */ }
  }, 3000);

  // The user's own natural "done" signal is closing the browser window — auto-save
  // right then instead of requiring a separate "Capture cookies" click afterward.
  session.browser.on('disconnected', () => {
    if (fullSession.handled) return;
    fullSession.handled = true;
    clearTimeout(fullSession.timer);
    clearInterval(fullSession.pollTimer);
    loginHandoffSessions.delete(site);
    const saved = persistSnapshot(site, fullSession, 'Login handoff auto-captured (window closed)');
    if (!saved) logger.warn('api', `Login window for ${site} closed before any cookies were seen`);
  });

  loginHandoffSessions.set(site, fullSession);
  logger.info('api', `Login handoff window opened for ${site} — waiting for user to log in`);
  res.json({ ok: true, site });
});

// Manual capture — for a user who wants to grab cookies without closing the window
// yet (e.g. still browsing). The disconnect handler above covers the common case.
app.post('/api/credentials/:site/login-handoff/capture', async (req, res) => {
  const { site } = req.params;
  const session = loginHandoffSessions.get(site);
  if (!session) return res.status(400).json({ error: 'No open login window for this site — click "Log in via browser" first.' });
  try {
    const cookies = await session.context.cookies();
    if (cookies.length) session.lastCookies = cookies;
    if (!session.lastCookies?.length) {
      return res.status(400).json({ error: 'No cookies found yet — finish logging in / pass the challenge in the browser window, then try again.' });
    }
    try { session.lastUA = await session.page.evaluate(() => navigator.userAgent); } catch { /* window may have been closed/navigated */ }
    persistSnapshot(site, session, 'Login handoff captured');
    res.json({ ok: true, site, cookieCount: session.lastCookies.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    closeHandoffSession(site);
  }
});

// Search history + saved listings
app.get('/api/history', (_req, res) => {
  res.json({
    searches: prefs.recentSearches(),
    interactions: prefs.recentInteractions(),
    saved: prefs.savedListings(),
  });
});

// Aggregate stats
app.get('/api/stats', (_req, res) => {
  res.json(prefs.stats());
});

// ---------- persistent renting brief (the agent's standing intent) ----------
app.post('/api/brief', (req, res) => {
  try {
    const brief = briefStore.upsert(req.body || {});
    logger.info('brief', `Brief saved (id ${brief.id}): ${brief.destination?.name || `${brief.destination?.lat},${brief.destination?.lng}`}`);
    res.json(brief);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/brief', (_req, res) => {
  const brief = briefStore.getActive();
  if (!brief) return res.status(404).json({ error: 'no active brief' });
  res.json(brief);
});

// ---------- proactive monitor ----------
app.post('/api/monitor/start', (_req, res) => {
  res.json(monitor.startMonitor(prefs));
});

app.post('/api/monitor/stop', (_req, res) => {
  res.json(monitor.stopMonitor());
});

app.get('/api/monitor/status', (_req, res) => {
  res.json(monitor.monitorStatus());
});

// Force one cycle immediately, independent of the schedule (for testing / manual trigger)
app.post('/api/monitor/run-now', async (_req, res) => {
  try {
    const result = await monitor.runNow(prefs);
    res.json(result || { skipped: true, reason: 'previous cycle still running or no active brief' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Recent alerts from the monitor
app.get('/api/alerts', (_req, res) => {
  res.json({ alerts: prefs.recentAlerts() });
});

// ---------- freshness sweep (backs the similarity cache's "still fresh?" check) ----------
app.post('/api/freshness/sweep', async (_req, res) => {
  try {
    const result = await freshness.runNow();
    res.json(result || { skipped: true, reason: 'previous sweep still running' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/freshness/status', (_req, res) => {
  res.json(freshness.sweepStatus());
});

// ---------- static frontend ----------
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Compass running → http://localhost:${PORT}`);
  console.log(`  LLM: ${LLM_API_KEY ? `configured (${LLM_MODEL || 'no model set'})` : 'NOT configured (rule-based fallback)'}`);
  console.log(`  Tavily: ${process.env.TAVILY_API_KEY ? 'configured' : 'not configured (using DuckDuckGo)'}`);
  console.log(`  DB: ${prefs.db?.open ? 'connected' : 'error'} (data/compass.db)`);
  console.log(`  Logs: logs/compass.log`);

  if (process.env.MONITOR_AUTOSTART === '1') {
    const status = monitor.startMonitor(prefs);
    if (status.running) console.log(`  Monitor: autostarted (brief ${status.briefId}, every ${status.intervalMin} min)`);
    else console.log(`  Monitor: autostart skipped (${status.reason})`);
  }

  if (process.env.FRESHNESS_SWEEP_AUTOSTART === '1') {
    const status = freshness.startSweep();
    console.log(`  Freshness sweep: autostarted (every ${status.intervalHours}h, cap ${status.cap} URLs/sweep)`);
  }

  // Warm the GTFS rail feed (lib/gtfs.js) so the first real search already benefits
  // from authoritative station→line data instead of a cold-cache OSM-only fallback.
  // Non-blocking — a failure here just means every commute stays on OSM heuristics.
  gtfs.warmGtfsCache().then(() => {
    console.log(`  GTFS rail feed: ${gtfs.gtfsNetworksForName('KL Sentral') ? 'loaded' : 'unavailable (using OSM-only line detection)'}`);
  });
});

process.on('uncaughtException', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ❌ Port ${PORT} is already in use. Try:\n     node server.js --port 3001\n     or: PORT=3001 npm start\n`);
    process.exit(1);
  }
  throw err;
});

// Don't leave visible Chromium windows running past server shutdown.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const site of loginHandoffSessions.keys()) closeHandoffSession(site);
    process.exit(0);
  });
}

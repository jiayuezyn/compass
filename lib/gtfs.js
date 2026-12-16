/**
 * lib/gtfs.js — official GTFS static feed for Prasarana rail (LRT/MRT/Monorail/BRT),
 * sourced from Malaysia's open-data API (api.data.gov.my/gtfs-static). This is the
 * operator's own station→line data — used as an authoritative overlay wherever a
 * station name from OSM matches one here, so interchange detection and line naming in
 * lib/evaluate.js reflect real line assignments instead of inferring them purely from
 * OSM tags (which are inconsistently filled in — see inferMode/canonicalizeNetworkName).
 *
 * Graceful degradation by design: if the feed is unreachable, `gtfsNetworksForName`
 * just returns null and every caller falls back to the OSM-only heuristics exactly as
 * before this module existed — same pattern as Playwright/LLM being optional elsewhere.
 */

const AdmZip = require('adm-zip');
const logger = require('./logger');
const { Graph, dijkstra, countTransfers } = require('./graph');

// Fixed transfer penalty at an interchange (switching lines at the same physical
// station) — matches the walk-based transfer penalty used elsewhere (lib/evaluate.js).
const TRANSFER_MIN = 8;
// How far a coordinate-fallback match (see candidateNodeIds below) will snap a named
// destination to its nearest GTFS stop when the name itself doesn't match the feed —
// matches lib/evaluate.js's own DIRECT_WALK_MAX_KM (0.8km), the walkable-to-a-station
// distance already established elsewhere in this codebase. Was 400m, which silently
// dropped destinations a normal 5-6min walk from their nearest station (e.g. Menara
// an office tower @ 523m from Bukit Bintang, another @ 485m from Phileo Damansara) — killing
// the whole central-area suggestion for BOTH destinations in a multi-dest search even
// though only one endpoint needed to fall outside the radius (see perDestDist check).
const COORD_FALLBACK_MAX_M = 800;

const GTFS_URL = 'https://api.data.gov.my/gtfs-static/prasarana?category=rapid-rail-kl';
const REFRESH_MS = 24 * 60 * 60 * 1000; // feed is "updated as required" — daily refresh is plenty

// Route codes as they actually appear in the feed's stops.txt `route_id` column. NOT
// always the code you'd expect from routes.txt — the live feed inconsistently tags the
// Kajang MRT line's stops as route_id="MRT" instead of "KGL" (a data-quality quirk of
// this open dataset). Falls back to the stop's `category` column (LRT/MRT/MR/BRT) for
// any route_id not listed here, so an unrecognized/renamed code degrades to a mode-level
// grouping rather than being dropped.
const ROUTE_ID_TO_NETWORK = {
  AG: 'ampang', KJ: 'kelana jaya', PH: 'sri petaling', KGL: 'kajang',
  PYL: 'putrajaya', MR: 'kl monorail', BRT: 'sunway brt', SA: 'shah alam',
};

// ---------- tiny RFC4180 CSV parser (GTFS text files are plain CSV with a header row) ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) row.push(field);
  if (row.length && (row.length > 1 || row[0] !== '')) rows.push(row);
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function normalizeName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function haversineMeters(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const dLat = (bLat - aLat) * Math.PI / 180;
  const dLng = (bLng - aLng) * Math.PI / 180;
  const la1 = aLat * Math.PI / 180, la2 = bLat * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// GTFS times are "H:MM:SS" or "HH:MM:SS", and can exceed 24:00:00 for a trip that
// runs past midnight — plain total-seconds parsing handles that fine (no Date object
// involved, so no timezone/rollover surprises).
function parseGtfsTimeToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec((t || '').trim());
  if (!m) return null;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / 60;
}

// Pure: stops.txt rows (already CSV-parsed) → Map<normalizedName, {name, lat, lng, networks:Set}>.
// Rows sharing a normalized stop_name accumulate every distinct network they carry — this
// is exactly how a real interchange (e.g. Masjid Jamek serving Ampang + Kelana Jaya + Sri
// Petaling) ends up with networks.size >= 2 once folded through here.
function buildStationIndex(stopRows) {
  const byName = new Map();
  for (const r of stopRows) {
    const name = (r.stop_name || '').trim();
    const norm = normalizeName(name);
    if (!norm) continue;
    const lat = parseFloat(r.stop_lat), lng = parseFloat(r.stop_lon);
    if (Number.isNaN(lat) || Number.isNaN(lng)) continue;
    const network = ROUTE_ID_TO_NETWORK[r.route_id] || (r.category || '').toLowerCase();
    if (!network) continue;
    let entry = byName.get(norm);
    if (!entry) { entry = { name, lat, lng, networks: new Set() }; byName.set(norm, entry); }
    entry.networks.add(network);
  }
  return byName;
}

// Pure: stops.txt rows → Map<stop_id, {name, lat, lng, normName}>. One entry per
// stop_id — unlike buildStationIndex (folds by name), this keeps every line's own
// stop_id distinct, which is exactly what the graph needs (a trip's stop_times
// reference stop_id, and an interchange really is 2+ distinct stop_ids that share a
// stop_name — that's how transfer edges below get identified).
function buildStopIndexById(stopRows) {
  const byId = new Map();
  for (const r of stopRows) {
    const stopId = (r.stop_id || '').trim();
    const name = (r.stop_name || '').trim();
    const lat = parseFloat(r.stop_lat), lng = parseFloat(r.stop_lon);
    if (!stopId || !name || Number.isNaN(lat) || Number.isNaN(lng)) continue;
    byId.set(stopId, { stopId, name, lat, lng, normName: normalizeName(name) });
  }
  return byId;
}

// Pure: stop_times.txt rows + the stop-by-id index → a real weighted rail graph.
// Nodes = stop_id. Ride edges = consecutive stops within one trip (directed — a
// train only runs one way per trip; the opposite direction comes from a separate
// trip_id in the same file), weighted by real minutes from the timetable
// (departure→arrival, not a speed guess). Transfer edges = every pair of distinct
// stop_ids that share a stop_name (an interchange), weighted by a fixed penalty,
// bidirectional (transferring platforms works both ways).
function buildRailGraph(stopById, stopTimesRows) {
  const graph = new Graph();
  for (const id of stopById.keys()) graph.addNode(id);

  const byTrip = new Map();
  for (const r of stopTimesRows) {
    const tripId = r.trip_id;
    const stopId = r.stop_id;
    if (!tripId || !stopId || !stopById.has(stopId)) continue;
    const seq = Number(r.stop_sequence);
    if (!Number.isFinite(seq)) continue;
    const arr = parseGtfsTimeToMinutes(r.arrival_time);
    const dep = parseGtfsTimeToMinutes(r.departure_time);
    if (arr == null || dep == null) continue;
    let rows = byTrip.get(tripId);
    if (!rows) { rows = []; byTrip.set(tripId, rows); }
    rows.push({ stopId, seq, arr, dep });
  }

  let edgeCount = 0;
  for (const rows of byTrip.values()) {
    rows.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i], b = rows[i + 1];
      const minutes = b.arr - a.dep;
      if (!(minutes > 0)) continue; // skip glitches (duplicate stops, midnight wraparound rows)
      graph.addEdge(a.stopId, b.stopId, minutes, { directed: true });
      edgeCount++;
    }
  }

  const byNormName = new Map();
  for (const s of stopById.values()) {
    let arr = byNormName.get(s.normName);
    if (!arr) { arr = []; byNormName.set(s.normName, arr); }
    arr.push(s);
  }
  let transferEdgeCount = 0;
  for (const group of byNormName.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        graph.addEdge(group[i].stopId, group[j].stopId, TRANSFER_MIN, { transfer: true });
        transferEdgeCount++;
      }
    }
  }

  logger.info('commute', `Rail graph built: ${graph.size} stations, ${edgeCount} ride edges, ${transferEdgeCount} transfer edges`);
  return { graph, stopById, byNormName };
}

let cache = null; // { fetchedAt, stationsByName, railGraph }
let inFlight = null;

async function fetchGtfsRail() {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(GTFS_URL, { signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`GTFS static ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const zip = new AdmZip(buf);
    const stopsEntry = zip.getEntry('stops.txt');
    if (!stopsEntry) throw new Error('stops.txt missing from feed');
    const stopRows = parseCsv(stopsEntry.getData().toString('utf8'));
    const stationsByName = buildStationIndex(stopRows);

    let railGraph = null;
    const stopTimesEntry = zip.getEntry('stop_times.txt');
    if (stopTimesEntry) {
      const stopById = buildStopIndexById(stopRows);
      const stopTimesRows = parseCsv(stopTimesEntry.getData().toString('utf8'));
      railGraph = buildRailGraph(stopById, stopTimesRows);
    } else {
      logger.warn('commute', 'stop_times.txt missing from feed — rail graph unavailable, falling back to distance heuristic');
    }

    cache = { fetchedAt: Date.now(), stationsByName, railGraph };
    logger.info('commute', `GTFS static feed loaded: ${stationsByName.size} rail stations from ${stopRows.length} stop entries`);
  } catch (e) {
    clearTimeout(t);
    logger.warn('commute', `GTFS static feed fetch failed (falling back to OSM-only line detection): ${e.message}`);
  }
}

function triggerRefreshIfNeeded() {
  const stale = !cache || (Date.now() - cache.fetchedAt > REFRESH_MS);
  if (stale && !inFlight) {
    inFlight = fetchGtfsRail().finally(() => { inFlight = null; });
  }
  return inFlight;
}

// Call once at server boot to have authoritative data ready before the first search
// (non-blocking either way — everything degrades gracefully if this is skipped or fails).
async function warmGtfsCache() {
  await triggerRefreshIfNeeded();
}

// Synchronous by design (see module doc) — reads whatever's in memory right now and
// kicks off a background refresh if the cache is cold/stale, but never blocks the caller.
function gtfsNetworksForName(name) {
  triggerRefreshIfNeeded();
  const entry = cache?.stationsByName.get(normalizeName(name));
  return entry ? [...entry.networks] : null;
}

// Pure: stations within `radiusM` of (lat,lng) from the official GTFS station list,
// sorted nearest-first. Used as a fallback for findNearbyStations (lib/evaluate.js)
// when Overpass (3rd-party OSM mirrors) is slow/unreachable — the operator's own
// station coordinates, already held in memory, have zero extra network dependency.
function stationsNearFromIndex(stationsByName, lat, lng, radiusM) {
  const out = [];
  for (const entry of stationsByName.values()) {
    const d = haversineMeters(lat, lng, entry.lat, entry.lng);
    if (d <= radiusM) out.push({ name: entry.name, lat: entry.lat, lng: entry.lng, distM: Math.round(d), networks: [...entry.networks] });
  }
  out.sort((a, b) => a.distM - b.distM);
  return out;
}

// Network-facing wrapper — reads the live GTFS cache, degrades to [] if it isn't ready.
function nearbyGtfsStations(lat, lng, radiusM = 1000) {
  triggerRefreshIfNeeded();
  if (!cache?.stationsByName || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  return stationsNearFromIndex(cache.stationsByName, lat, lng, radiusM);
}

// Every stop_id sharing this station's name (its "platforms" across lines/directions
// — entering at any of them is free, they're the same physical station). Falls back
// to the nearest GTFS stop within COORD_FALLBACK_MAX_M when the name doesn't match
// anything in the feed (e.g. an OSM-only station the GTFS feed doesn't carry).
function candidateNodeIds(railGraph, station) {
  const byName = railGraph.byNormName.get(normalizeName(station?.name));
  if (byName?.length) return byName.map(s => s.stopId);

  if (!Number.isFinite(station?.lat) || !Number.isFinite(station?.lng)) return [];
  let nearest = null;
  for (const s of railGraph.stopById.values()) {
    const d = haversineMeters(station.lat, station.lng, s.lat, s.lng);
    if (d <= COORD_FALLBACK_MAX_M && (!nearest || d < nearest.d)) nearest = { d, normName: s.normName };
  }
  if (!nearest) return [];
  return (railGraph.byNormName.get(nearest.normName) || []).map(s => s.stopId);
}

// Real shortest-time rail path between two stations using the GTFS timetable graph
// (Dijkstra, multi-source/multi-sink over every platform each station name maps to).
// Returns null if the graph isn't ready yet or neither station maps onto it — callers
// fall back to the haversine+speed heuristic in that case (see lib/evaluate.js).
function shortestRailMinutes(originStation, destStation) {
  triggerRefreshIfNeeded();
  const railGraph = cache?.railGraph;
  if (!railGraph) return null;

  const originIds = candidateNodeIds(railGraph, originStation);
  const destIds = candidateNodeIds(railGraph, destStation);
  if (!originIds.length || !destIds.length) return null;

  const { dist, prev } = dijkstra(railGraph.graph, originIds.map(id => [id, 0]));
  let best = null;
  for (const id of destIds) {
    if (dist.has(id) && (!best || dist.get(id) < best.minutes)) best = { minutes: dist.get(id), nodeId: id };
  }
  if (!best) return null;

  const transferCount = countTransfers(prev, best.nodeId);
  return { minutes: best.minutes, direct: transferCount === 0, transferCount };
}

// Pure: given an already-built railGraph (see buildRailGraph) + 2+ destinations, ranks
// every GTFS station by its WORST-CASE (max) real-timetable commute time across all of
// them — "where's a fair/central place to live" independent of any scraped listing.
// One Dijkstra run PER DESTINATION (not per station) computes distance to every station
// at once, so this stays cheap even with hundreds of stations. Exported separately from
// recommendCentralAreas so it's unit-testable against a fixture graph, no network/cache.
function centralAreasFromGraph(railGraph, destinations, { maxResults = 8, minCombinedMin = 3 } = {}) {
  if (!Array.isArray(destinations) || destinations.length < 2) return [];

  const perDestDist = destinations.map(dest => {
    const ids = candidateNodeIds(railGraph, dest);
    return ids.length ? dijkstra(railGraph.graph, ids.map(id => [id, 0])).dist : null;
  });
  if (perDestDist.some(d => !d)) return []; // a destination isn't reachable on the rail network at all

  const results = [];
  for (const group of railGraph.byNormName.values()) {
    const rep = group[0]; // representative stop — every stopId in the group is the same physical station
    const perDestinationMin = perDestDist.map(distMap => {
      let best = null;
      for (const s of group) {
        const d = distMap.get(s.stopId);
        if (d != null && (best == null || d < best)) best = d;
      }
      return best;
    });
    if (perDestinationMin.some(m => m == null)) continue; // unreachable from at least one destination
    const combinedMin = Math.max(...perDestinationMin);
    if (combinedMin < minCombinedMin) continue; // skip stations that basically ARE a destination
    results.push({
      name: rep.name, lat: rep.lat, lng: rep.lng,
      combinedMin: Math.round(combinedMin),
      perDestinationMin: perDestinationMin.map(m => Math.round(m))
    });
  }
  results.sort((a, b) => a.combinedMin - b.combinedMin);
  return results.slice(0, maxResults);
}

// Network-facing wrapper — reads the live GTFS cache, degrades to [] if it isn't ready
// (callers treat an empty list as "no central-area suggestions", not an error).
function recommendCentralAreas(destinations, opts) {
  triggerRefreshIfNeeded();
  const railGraph = cache?.railGraph;
  if (!railGraph) return [];
  return centralAreasFromGraph(railGraph, destinations, opts);
}

module.exports = {
  warmGtfsCache,
  shortestRailMinutes,
  centralAreasFromGraph,
  recommendCentralAreas,
  stationsNearFromIndex,
  nearbyGtfsStations,
  gtfsNetworksForName,
  fetchGtfsRail,
  buildStationIndex,
  buildStopIndexById,
  buildRailGraph,
  parseCsv,
  normalizeName,
  ROUTE_ID_TO_NETWORK,
};

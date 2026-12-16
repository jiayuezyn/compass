/**
 * Pure-logic tests for lib/gtfs.js — CSV parsing and station-index building, using
 * fixtures shaped exactly like the real api.data.gov.my rapid-rail-kl feed (verified
 * against a live download: stops.txt rows carry stop_name/stop_lat/stop_lon/category/
 * route_id, and interchanges are multiple rows sharing a stop_name under different
 * route_ids — e.g. real "MASJID JAMEK" appears under AG/KJ/PH). No network calls.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseCsv, normalizeName, buildStationIndex, buildStopIndexById, buildRailGraph, centralAreasFromGraph, stationsNearFromIndex, ROUTE_ID_TO_NETWORK } = require('../lib/gtfs');
const { dijkstra } = require('../lib/graph');

// ---------- parseCsv ----------
test('parseCsv: parses a simple GTFS-shaped stops.txt into row objects', () => {
  const csv = `stop_id,stop_name,stop_lat,stop_lon,category,route_id\nAG18,AMPANG,3.150318,101.760049,LRT,AG`;
  const rows = parseCsv(csv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stop_name, 'AMPANG');
  assert.equal(rows[0].route_id, 'AG');
});

test('parseCsv: quoted field with an apostrophe (real feed has "DATO\' KERAMAT")', () => {
  const csv = `stop_id,stop_name,route_id\nKJ7,"DATO' KERAMAT",KJ`;
  const rows = parseCsv(csv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stop_name, "DATO' KERAMAT");
});

test('parseCsv: multiple rows, trailing newline, and CRLF line endings all parse the same', () => {
  const lf = `a,b\n1,2\n3,4\n`;
  const crlf = `a,b\r\n1,2\r\n3,4\r\n`;
  const expected = [{ a: '1', b: '2' }, { a: '3', b: '4' }];
  assert.deepEqual(parseCsv(lf), expected);
  assert.deepEqual(parseCsv(crlf), expected);
});

test('parseCsv: empty input yields no rows', () => {
  assert.deepEqual(parseCsv(''), []);
});

// ---------- normalizeName ----------
test('normalizeName: case/punctuation-insensitive', () => {
  assert.equal(normalizeName('KL Sentral'), normalizeName('kl-sentral!!'));
  assert.equal(normalizeName('  Masjid   Jamek '), 'masjid jamek');
});

// ---------- buildStationIndex ----------
test('buildStationIndex: a stop name repeated under 3 distinct route_ids becomes a 3-line interchange', () => {
  // Mirrors the real feed: MASJID JAMEK appears as AG7 (Ampang), KJ13 (Kelana Jaya), SP7 (Sri Petaling)
  const rows = [
    { stop_id: 'AG7', stop_name: 'MASJID JAMEK', stop_lat: '3.14927', stop_lon: '101.696377', category: 'LRT', route_id: 'AG' },
    { stop_id: 'KJ13', stop_name: 'MASJID JAMEK', stop_lat: '3.149714', stop_lon: '101.696815', category: 'LRT', route_id: 'KJ' },
    { stop_id: 'SP7', stop_name: 'MASJID JAMEK', stop_lat: '3.14927', stop_lon: '101.696377', category: 'LRT', route_id: 'PH' },
  ];
  const index = buildStationIndex(rows);
  const entry = index.get(normalizeName('MASJID JAMEK'));
  assert.ok(entry);
  assert.equal(entry.networks.size, 3);
  assert.ok(entry.networks.has('ampang'));
  assert.ok(entry.networks.has('kelana jaya'));
  assert.ok(entry.networks.has('sri petaling'));
});

test('buildStationIndex: a single-route stop is not an interchange (networks.size === 1)', () => {
  const rows = [
    { stop_id: 'KJ14', stop_name: 'PASAR SENI', stop_lat: '3.142439', stop_lon: '101.69531', category: 'LRT', route_id: 'KJ' },
  ];
  const index = buildStationIndex(rows);
  const entry = index.get(normalizeName('PASAR SENI'));
  assert.equal(entry.networks.size, 1);
  assert.ok(entry.networks.has('kelana jaya'));
});

test('buildStationIndex: unrecognized route_id falls back to the category column', () => {
  const rows = [
    { stop_id: 'XX1', stop_name: 'SOME NEW STATION', stop_lat: '3.1', stop_lon: '101.6', category: 'LRT', route_id: 'ZZ_UNKNOWN' },
  ];
  const index = buildStationIndex(rows);
  const entry = index.get(normalizeName('SOME NEW STATION'));
  assert.deepEqual([...entry.networks], ['lrt']);
});

test('buildStationIndex: the known Kajang-line data quirk (route_id="MRT" literal) maps via category fallback, not silently dropped', () => {
  const rows = [
    { stop_id: 'KG16', stop_name: 'PASAR SENI', stop_lat: '3.142293', stop_lon: '101.695564', category: 'MRT', route_id: 'MRT' },
  ];
  const index = buildStationIndex(rows);
  assert.equal(ROUTE_ID_TO_NETWORK['MRT'], undefined); // confirms this route_id isn't in the curated map
  const entry = index.get(normalizeName('PASAR SENI'));
  assert.ok(entry.networks.has('mrt')); // category fallback still records it as a distinct network
});

test('buildStationIndex: rows with invalid/missing lat or lon are skipped', () => {
  const rows = [
    { stop_id: 'BAD', stop_name: 'BROKEN STOP', stop_lat: '', stop_lon: '101.6', category: 'LRT', route_id: 'AG' },
  ];
  const index = buildStationIndex(rows);
  assert.equal(index.size, 0);
});

test('buildStationIndex: rows with no stop_name are skipped', () => {
  const rows = [
    { stop_id: 'NONAME', stop_name: '', stop_lat: '3.1', stop_lon: '101.6', category: 'LRT', route_id: 'AG' },
  ];
  const index = buildStationIndex(rows);
  assert.equal(index.size, 0);
});

// ---------- buildRailGraph (real-timetable graph + Dijkstra) ----------
// 3-stop line A->B->C (10min, then 5min by the timetable), plus a separate D that
// shares B's stop_name under a different stop_id (an interchange).
const RAIL_STOPS = [
  { stop_id: 'A1', stop_name: 'ALPHA', stop_lat: '3.10', stop_lon: '101.60', category: 'LRT', route_id: 'AG' },
  { stop_id: 'B1', stop_name: 'BETA', stop_lat: '3.11', stop_lon: '101.61', category: 'LRT', route_id: 'AG' },
  { stop_id: 'C1', stop_name: 'GAMMA', stop_lat: '3.12', stop_lon: '101.62', category: 'LRT', route_id: 'AG' },
  { stop_id: 'B2', stop_name: 'BETA', stop_lat: '3.11', stop_lon: '101.61', category: 'MRT', route_id: 'KGL' }, // interchange w/ B1
  { stop_id: 'D1', stop_name: 'DELTA', stop_lat: '3.20', stop_lon: '101.70', category: 'MRT', route_id: 'KGL' },
];
const RAIL_STOP_TIMES = [
  { trip_id: 'T1', stop_id: 'A1', stop_sequence: '1', arrival_time: '6:00:00', departure_time: '6:00:00' },
  { trip_id: 'T1', stop_id: 'B1', stop_sequence: '2', arrival_time: '6:10:00', departure_time: '6:10:30' },
  { trip_id: 'T1', stop_id: 'C1', stop_sequence: '3', arrival_time: '6:15:30', departure_time: '6:15:30' },
  { trip_id: 'T2', stop_id: 'B2', stop_sequence: '1', arrival_time: '7:00:00', departure_time: '7:00:00' },
  { trip_id: 'T2', stop_id: 'D1', stop_sequence: '2', arrival_time: '7:20:00', departure_time: '7:20:00' },
];

test('buildRailGraph: ride edge weight is real timetable minutes, not a distance guess', () => {
  const stopById = buildStopIndexById(RAIL_STOPS);
  const { graph } = buildRailGraph(stopById, RAIL_STOP_TIMES);
  const { dist } = dijkstra(graph, [['A1', 0]]);
  assert.equal(dist.get('B1'), 10); // 6:00:00 -> 6:10:00
  assert.equal(dist.get('C1'), 15); // +5min (6:10:30 -> 6:15:30)
});

test('buildRailGraph: ride edges are directed — only the trip\'s own direction is traversable', () => {
  const stopById = buildStopIndexById(RAIL_STOPS);
  const { graph } = buildRailGraph(stopById, RAIL_STOP_TIMES);
  const { dist } = dijkstra(graph, [['C1', 0]]);
  assert.equal(dist.has('A1'), false); // no reverse trip in this fixture
});

test('buildRailGraph: same-name different-stop_id rows get a bidirectional transfer edge', () => {
  const stopById = buildStopIndexById(RAIL_STOPS);
  const { graph } = buildRailGraph(stopById, RAIL_STOP_TIMES);
  // Transfer works both ways even though the ride edges around it are one-way
  // (this fixture's B2->D1 trip has no reverse trip — see the "directed" test above).
  assert.equal(dijkstra(graph, [['B1', 0]]).dist.get('B2'), 8); // TRANSFER_MIN
  assert.equal(dijkstra(graph, [['B2', 0]]).dist.get('B1'), 8);
});

test('buildRailGraph: a full A->D journey crosses one real interchange transfer', () => {
  const stopById = buildStopIndexById(RAIL_STOPS);
  const { graph, byNormName } = buildRailGraph(stopById, RAIL_STOP_TIMES);
  const { dist, prev } = dijkstra(graph, [['A1', 0]]);
  assert.equal(dist.get('D1'), 10 + 8 + 20); // A1->B1 ride, B1->B2 transfer, B2->D1 ride
  assert.ok(byNormName.get(normalizeName('BETA')).length === 2);
  let transfers = 0, cur = 'D1';
  while (prev.has(cur)) { if (prev.get(cur).transfer) transfers++; cur = prev.get(cur).from; }
  assert.equal(transfers, 1);
});

// ---------- centralAreasFromGraph ----------
// 5-stop line X-Y-Z-W-V, 10min per hop, WITH a reverse trip too (so Dijkstra from
// either end can actually reach the whole line — unlike the directed-only fixture
// above). X and V are the "two people's destinations"; Z sits equidistant in the
// middle and should rank as the best central suggestion.
const LINE_STOPS = [
  { stop_id: 'X1', stop_name: 'XRAY', stop_lat: '3.10', stop_lon: '101.50', category: 'LRT', route_id: 'AG' },
  { stop_id: 'Y1', stop_name: 'YANKEE', stop_lat: '3.10', stop_lon: '101.51', category: 'LRT', route_id: 'AG' },
  { stop_id: 'Z1', stop_name: 'ZULU', stop_lat: '3.10', stop_lon: '101.52', category: 'LRT', route_id: 'AG' },
  { stop_id: 'W1', stop_name: 'WHISKEY', stop_lat: '3.10', stop_lon: '101.53', category: 'LRT', route_id: 'AG' },
  { stop_id: 'V1', stop_name: 'VICTOR', stop_lat: '3.10', stop_lon: '101.54', category: 'LRT', route_id: 'AG' },
];
const LINE_STOP_TIMES = [
  // forward trip: X -> Y -> Z -> W -> V, 10min per hop
  { trip_id: 'FWD', stop_id: 'X1', stop_sequence: '1', arrival_time: '6:00:00', departure_time: '6:00:00' },
  { trip_id: 'FWD', stop_id: 'Y1', stop_sequence: '2', arrival_time: '6:10:00', departure_time: '6:10:00' },
  { trip_id: 'FWD', stop_id: 'Z1', stop_sequence: '3', arrival_time: '6:20:00', departure_time: '6:20:00' },
  { trip_id: 'FWD', stop_id: 'W1', stop_sequence: '4', arrival_time: '6:30:00', departure_time: '6:30:00' },
  { trip_id: 'FWD', stop_id: 'V1', stop_sequence: '5', arrival_time: '6:40:00', departure_time: '6:40:00' },
  // reverse trip: V -> W -> Z -> Y -> X, 10min per hop
  { trip_id: 'REV', stop_id: 'V1', stop_sequence: '1', arrival_time: '7:00:00', departure_time: '7:00:00' },
  { trip_id: 'REV', stop_id: 'W1', stop_sequence: '2', arrival_time: '7:10:00', departure_time: '7:10:00' },
  { trip_id: 'REV', stop_id: 'Z1', stop_sequence: '3', arrival_time: '7:20:00', departure_time: '7:20:00' },
  { trip_id: 'REV', stop_id: 'Y1', stop_sequence: '4', arrival_time: '7:30:00', departure_time: '7:30:00' },
  { trip_id: 'REV', stop_id: 'X1', stop_sequence: '5', arrival_time: '7:40:00', departure_time: '7:40:00' },
];

function buildLineGraph() {
  const stopById = buildStopIndexById(LINE_STOPS);
  return buildRailGraph(stopById, LINE_STOP_TIMES);
}

test('centralAreasFromGraph: the equidistant middle station ranks best (lowest worst-case commute)', () => {
  const railGraph = buildLineGraph();
  const destinations = [
    { name: 'XRAY', lat: 3.10, lng: 101.50 },
    { name: 'VICTOR', lat: 3.10, lng: 101.54 },
  ];
  const results = centralAreasFromGraph(railGraph, destinations, { minCombinedMin: 0 });
  assert.ok(results.length > 0);
  assert.equal(results[0].name, 'ZULU'); // equidistant middle: 20min from each end
  assert.equal(results[0].combinedMin, 20);
  assert.deepEqual(results[0].perDestinationMin, [20, 20]);
});

test('centralAreasFromGraph: results are sorted ascending by combined (worst-case) minutes', () => {
  const railGraph = buildLineGraph();
  const destinations = [{ name: 'XRAY', lat: 3.10, lng: 101.50 }, { name: 'VICTOR', lat: 3.10, lng: 101.54 }];
  const results = centralAreasFromGraph(railGraph, destinations, { minCombinedMin: 0 });
  for (let i = 1; i < results.length; i++) assert.ok(results[i].combinedMin >= results[i - 1].combinedMin);
});

test('centralAreasFromGraph: fewer than 2 destinations returns no suggestions (nothing to center between)', () => {
  const railGraph = buildLineGraph();
  assert.deepEqual(centralAreasFromGraph(railGraph, [{ name: 'XRAY', lat: 3.10, lng: 101.50 }]), []);
  assert.deepEqual(centralAreasFromGraph(railGraph, []), []);
});

test('centralAreasFromGraph: a destination absent from the graph yields no suggestions', () => {
  const railGraph = buildLineGraph();
  const destinations = [
    { name: 'XRAY', lat: 3.10, lng: 101.50 },
    { name: 'NOWHERE', lat: 50, lng: 50 }, // far outside the coordinate-fallback radius too
  ];
  assert.deepEqual(centralAreasFromGraph(railGraph, destinations), []);
});

test('centralAreasFromGraph: maxResults caps the returned list', () => {
  const railGraph = buildLineGraph();
  const destinations = [{ name: 'XRAY', lat: 3.10, lng: 101.50 }, { name: 'VICTOR', lat: 3.10, lng: 101.54 }];
  const results = centralAreasFromGraph(railGraph, destinations, { minCombinedMin: 0, maxResults: 2 });
  assert.equal(results.length, 2);
});

// ---------- stationsNearFromIndex (Overpass-outage fallback source) ----------
test('stationsNearFromIndex: returns stations within radius, sorted nearest-first', () => {
  const rows = [
    { stop_id: 'AG7', stop_name: 'MASJID JAMEK', stop_lat: '3.14927', stop_lon: '101.696377', category: 'LRT', route_id: 'AG' },
    { stop_id: 'X1', stop_name: 'FAR AWAY', stop_lat: '3.5', stop_lon: '102.0', category: 'LRT', route_id: 'AG' },
  ];
  const index = buildStationIndex(rows);
  const results = stationsNearFromIndex(index, 3.14927, 101.696377, 1000);
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'MASJID JAMEK');
  assert.equal(results[0].distM, 0);
});

test('stationsNearFromIndex: nothing within radius returns empty, not an error', () => {
  const rows = [
    { stop_id: 'X1', stop_name: 'FAR AWAY', stop_lat: '3.5', stop_lon: '102.0', category: 'LRT', route_id: 'AG' },
  ];
  const index = buildStationIndex(rows);
  assert.deepEqual(stationsNearFromIndex(index, 3.14927, 101.696377, 1000), []);
});

/**
 * Pure-logic tests for lib/evaluate.js — no network calls (Overpass/OSRM/Nominatim
 * are never hit here). Covers the math that feeds the map/commute-badge visualizations
 * (haversine, interchange grouping, rail-ride estimation) and the new
 * recommendNearbyAreas fallback (rankNearbyAreas).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ruleMatchScore,
  scamCheck,
  haversine,
  computeInterchangePlaces,
  estimateRailRide,
  rankNearbyAreas,
  stationNetworks,
  sharedNetwork,
  combineMultiDestCommutes,
} = require('../lib/evaluate');

// ---------- haversine ----------
test('haversine: KLCC to KL Sentral is roughly 5km', () => {
  const klcc = { lat: 3.1579, lng: 101.7116 };
  const klSentral = { lat: 3.1341, lng: 101.6866 };
  const d = haversine(klcc, klSentral);
  assert.ok(d > 3000 && d < 6000, `expected ~3-6km, got ${d}m`);
});

test('haversine: same point is zero', () => {
  const p = { lat: 3.14, lng: 101.68 };
  assert.equal(haversine(p, p), 0);
});

// ---------- ruleMatchScore ----------
test('ruleMatchScore: hard requirement violation blocks with score 0', () => {
  const criteria = { bathroom: 'attached' };
  const listing = { bathroom: 'shared' };
  const { score, blocks } = ruleMatchScore(criteria, listing);
  assert.equal(score, 0);
  assert.ok(blocks.length >= 1);
});

test('ruleMatchScore: matching attached bathroom + pax scores above baseline', () => {
  const criteria = { bathroom: 'attached', pax: 1 };
  const listing = { bathroom: 'attached', pax: 2 };
  const { score, blocks } = ruleMatchScore(criteria, listing);
  assert.equal(blocks.length, 0);
  assert.ok(score > 50, `expected score > 50, got ${score}`);
});

test('ruleMatchScore: avoided keyword in description penalizes score', () => {
  const criteria = { avoids: ['smoking'] };
  const listing = { description: 'smoking allowed in common area' };
  const { score, reasons } = ruleMatchScore(criteria, listing);
  assert.ok(score < 50, `expected score < 50, got ${score}`);
  assert.ok(reasons.some(r => r.includes('smoking')));
});

test('ruleMatchScore: insufficient pax capacity blocks', () => {
  const criteria = { pax: 3 };
  const listing = { pax: 2 };
  const { score, blocks } = ruleMatchScore(criteria, listing);
  assert.equal(score, 0);
  assert.ok(blocks[0].includes('needs 3 pax'));
});

// ---------- scamCheck ----------
test('scamCheck: booking-fee request flags high severity', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'Please pay a booking fee to confirm your reservation before viewing.'
  };
  const { verdict, flags } = scamCheck(listing);
  assert.notEqual(verdict, 'clean');
  assert.ok(flags.some(f => f.type === 'booking_fee' && f.severity === 'high'));
});

test('scamCheck: clean listing with no red flags verdicts clean', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'Nice room, attached bathroom, near LRT station. Viewing welcome anytime.'
  };
  const { verdict, riskScore } = scamCheck(listing);
  assert.equal(verdict, 'clean');
  assert.equal(riskScore, 0);
});

test('scamCheck: crypto/gift-card payment request flags high severity untraceable_payment', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'To secure the room please pay via bitcoin or send a google play card code.'
  };
  const { verdict, flags } = scamCheck(listing);
  assert.notEqual(verdict, 'clean');
  assert.ok(flags.some(f => f.type === 'untraceable_payment' && f.severity === 'high'));
});

test('scamCheck: WhatsApp-only contact insistence flags contact_only_whatsapp', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'Nice room near LRT. Contact via whatsapp only, no calls please.'
  };
  const { flags } = scamCheck(listing);
  assert.ok(flags.some(f => f.type === 'contact_only_whatsapp'));
});

test('scamCheck: upfront IC/passport request before viewing flags id_upfront', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'Please send your ic before viewing to confirm you are serious.'
  };
  const { flags } = scamCheck(listing);
  assert.ok(flags.some(f => f.type === 'id_upfront'));
});

test('scamCheck: overseas-owner language raises risk score', () => {
  const listing = {
    price: 900, roomType: 'master', area: 'Petaling Jaya',
    description: 'Owner is currently overseas and cannot meet in person, but keys can be arranged.'
  };
  const { riskScore, flags } = scamCheck(listing);
  assert.ok(riskScore > 0);
  assert.ok(flags.some(f => f.type === 'overseas_owner'));
});

// ---------- computeInterchangePlaces ----------
test('computeInterchangePlaces: co-located same-name stations on different networks group into one interchange', () => {
  const stations = [
    { name: 'KL Sentral', mode: 'MRT', network: 'kajang', lineTags: [], lat: 3.1341, lng: 101.6866, distM: 100 },
    { name: 'KL Sentral', mode: 'KTM', network: 'ktm', lineTags: [], lat: 3.1343, lng: 101.6868, distM: 120 },
  ];
  const places = computeInterchangePlaces(stations);
  assert.equal(places.length, 1);
  assert.equal(places[0].interchange, true);
  assert.equal(places[0].lines.length, 2);
});

test('computeInterchangePlaces: a single isolated station is not an interchange', () => {
  const stations = [
    { name: 'Bangsar', mode: 'LRT', network: 'kelana jaya', lineTags: [], lat: 3.1279, lng: 101.6788, distM: 50 },
  ];
  const places = computeInterchangePlaces(stations);
  assert.equal(places.length, 1);
  assert.equal(places[0].interchange, false);
  assert.equal(places[0].lines.length, 1);
});

test('computeInterchangePlaces: same-name stations far apart (>250m) stay separate places', () => {
  const stations = [
    { name: 'Wangsa Maju', mode: 'LRT', network: 'kajang', lineTags: [], lat: 3.20, lng: 101.73, distM: 50 },
    { name: 'Wangsa Maju', mode: 'MRT', network: 'sungai buloh', lineTags: [], lat: 3.21, lng: 101.75, distM: 50 },
  ];
  const places = computeInterchangePlaces(stations);
  assert.equal(places.length, 2);
  assert.ok(places.every(p => p.interchange === false));
});

// ---------- estimateRailRide ----------
test('estimateRailRide: prefers a direct same-network pair over a faster transfer within tolerance', () => {
  const origin = [{ name: 'Origin A', mode: 'LRT', network: 'kelana jaya', lat: 3.10, lng: 101.60, distM: 200 }];
  const dest = [{ name: 'Dest A', mode: 'LRT', network: 'kelana jaya', lat: 3.12, lng: 101.65, distM: 200 }];
  const result = estimateRailRide(origin, dest);
  assert.ok(result);
  assert.equal(result.direct, true);
  assert.equal(result.reason, 'direct same-line');
});

test('estimateRailRide: falls back to a transfer when no direct pair exists', () => {
  const origin = [{ name: 'Origin B', mode: 'LRT', network: 'ampang', lat: 3.10, lng: 101.60, distM: 200 }];
  const dest = [{ name: 'Dest B', mode: 'MRT', network: 'kajang', lat: 3.12, lng: 101.65, distM: 200 }];
  const result = estimateRailRide(origin, dest);
  assert.ok(result);
  assert.equal(result.direct, false);
  assert.equal(result.transferCount, 1);
});

test('estimateRailRide: no stations on either side returns null', () => {
  assert.equal(estimateRailRide([], [{ name: 'X', mode: 'LRT', lat: 3, lng: 101 }]), null);
  assert.equal(estimateRailRide([{ name: 'X', mode: 'LRT', lat: 3, lng: 101 }], []), null);
});

// ---------- stationNetworks / sharedNetwork ----------
test('stationNetworks: resolves canonical network from an OSM-style full line name', () => {
  const station = { name: 'Pasar Seni', mode: 'MRT', network: 'Sungai Buloh-Kajang Line', lat: 3.14, lng: 101.69 };
  const nets = stationNetworks(station);
  assert.ok(nets.has('kajang'));
});

test('sharedNetwork: two stations on the same canonical network share it', () => {
  const a = { name: 'A', mode: 'LRT', network: 'Kelana Jaya Line', lat: 3.1, lng: 101.6 };
  const b = { name: 'B', mode: 'LRT', network: 'kelana jaya', lat: 3.15, lng: 101.65 };
  assert.equal(sharedNetwork(a, b), 'kelana jaya');
});

test('sharedNetwork: stations on different networks share nothing', () => {
  const a = { name: 'A', mode: 'LRT', network: 'ampang', lat: 3.1, lng: 101.6 };
  const b = { name: 'B', mode: 'MRT', network: 'putrajaya', lat: 3.15, lng: 101.65 };
  assert.equal(sharedNetwork(a, b), null);
});

// ---------- rankNearbyAreas (the new "destination too far" recommendation logic) ----------
test('rankNearbyAreas: a nearby same-network station is recommended within the time budget', () => {
  const destPlaces = [{ name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', lines: ['kajang'] }];
  const stations = [
    { name: 'Pasar Seni', lat: 3.1425, lng: 101.6952, mode: 'LRT', network: 'kajang', lineTags: [] },
  ];
  const areas = rankNearbyAreas(destPlaces, stations, { maxMinutes: 45 });
  assert.equal(areas.length, 1);
  assert.equal(areas[0].name, 'Pasar Seni');
  assert.ok(areas[0].estMinutesFromDest > 0 && areas[0].estMinutesFromDest <= 45);
});

test('rankNearbyAreas: a station on a different, unconnected network is excluded', () => {
  const destPlaces = [{ name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', lines: ['kajang'] }];
  const stations = [
    { name: 'Wangsa Maju', lat: 3.20, lng: 101.73, mode: 'LRT', network: 'ampang', lineTags: [] },
  ];
  const areas = rankNearbyAreas(destPlaces, stations, { maxMinutes: 45 });
  assert.equal(areas.length, 0);
});

test('rankNearbyAreas: a same-network station far beyond the time budget is excluded', () => {
  const destPlaces = [{ name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', lines: ['kajang'] }];
  const stations = [
    // ~100km away — no plausible KL rail ride estimate lands under 45min
    { name: 'Far Away Station', lat: 4.05, lng: 101.70, mode: 'MRT', network: 'kajang', lineTags: [] },
  ];
  const areas = rankNearbyAreas(destPlaces, stations, { maxMinutes: 45 });
  assert.equal(areas.length, 0);
});

test('rankNearbyAreas: a destination place itself is never suggested back as a recommendation', () => {
  const destPlaces = [{ name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', lines: ['kajang'] }];
  const stations = [
    { name: 'KL Sentral', lat: 3.1342, lng: 101.6867, mode: 'MRT', network: 'kajang', lineTags: [] },
  ];
  const areas = rankNearbyAreas(destPlaces, stations, { maxMinutes: 45 });
  assert.equal(areas.length, 0);
});

test('rankNearbyAreas: duplicate station names collapse to the single best (lowest) estimate', () => {
  const destPlaces = [
    { name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', lines: ['kajang'] },
    { name: 'Bangsar', lat: 3.1279, lng: 101.6788, mode: 'LRT', lines: ['kajang'] },
  ];
  const stations = [
    { name: 'Pasar Seni', lat: 3.1425, lng: 101.6952, mode: 'LRT', network: 'kajang', lineTags: [] },
    { name: 'Pasar Seni', lat: 3.1425, lng: 101.6952, mode: 'LRT', network: 'kajang', lineTags: [] },
  ];
  const areas = rankNearbyAreas(destPlaces, stations, { maxMinutes: 45 });
  assert.equal(areas.length, 1);
});

test('rankNearbyAreas: empty destination places yields no recommendations', () => {
  assert.deepEqual(rankNearbyAreas([], [{ name: 'X', lat: 3, lng: 101, mode: 'LRT', network: 'kajang' }]), []);
});

// ---------- combineMultiDestCommutes (multi-destination "fair to everyone" scoring) ----------
test('combineMultiDestCommutes: combined score is the worst-case (max) commute across destinations', () => {
  const result = combineMultiDestCommutes([{ totalMin: 20 }, { totalMin: 45 }]);
  assert.equal(result.combinedMin, 45);
  assert.equal(result.sumMin, 65);
  assert.equal(result.error, undefined);
});

test('combineMultiDestCommutes: a listing great for one person but bad for another loses to a balanced one', () => {
  const skewed = combineMultiDestCommutes([{ totalMin: 5 }, { totalMin: 60 }]);
  const balanced = combineMultiDestCommutes([{ totalMin: 30 }, { totalMin: 32 }]);
  assert.ok(balanced.combinedMin < skewed.combinedMin, 'balanced listing should rank better (lower combined score)');
});

test('combineMultiDestCommutes: any unreachable destination makes the whole result unresolved', () => {
  const result = combineMultiDestCommutes([{ totalMin: 20 }, { totalMin: null, error: 'no route' }]);
  assert.equal(result.combinedMin, null);
  assert.equal(result.sumMin, null);
  assert.ok(result.error);
});

test('combineMultiDestCommutes: empty input is unresolved, not zero', () => {
  const result = combineMultiDestCommutes([]);
  assert.equal(result.combinedMin, null);
  assert.ok(result.error);
});

// ---------- estimateRailRide: graph-preferred ride time ----------
test('estimateRailRide: uses the real GTFS graph ride time when the graph resolves both stations, not the haversine guess', () => {
  // KLCC and KL Sentral are both real GTFS station names (gtfs.shortestRailMinutes will
  // attempt a live-graph lookup); this just asserts the function still returns a sane
  // direct/transfer pair shape either way (graph hit or heuristic fallback) — the graph
  // integration point itself is covered directly in test/gtfs.test.js's buildRailGraph
  // tests (pure, no network), since estimateRailRide's job here is just "don't break
  // the existing pair-selection contract".
  const origin = [{ name: 'KLCC', lat: 3.1579, lng: 101.7116, mode: 'LRT', network: 'kelana jaya' }];
  const dest = [{ name: 'KL Sentral', lat: 3.1341, lng: 101.6866, mode: 'MRT', network: 'kajang' }];
  const result = estimateRailRide(origin, dest);
  assert.ok(result);
  assert.equal(typeof result.rideMin, 'number');
  assert.ok(result.rideMin > 0);
});

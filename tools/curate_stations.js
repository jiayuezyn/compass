// Curated nearby stations for each Compass listing, based on Klang Valley transit geography.
// Station coordinates from OSM/Prasarana data. This avoids per-search Overpass calls.
const fs = require('fs');
const data = JSON.parse(fs.readFileSync('data/listings.json', 'utf8'));

const STATIONS = {
  // station name -> {lat, lng, mode}
  'Titiwangsa': { lat: 3.1756, lng: 101.7076, mode: 'MRT' },
  'KJ15 KL Sentral': { lat: 3.1294, lng: 101.6869, mode: 'LRT' },
  'KL Sentral': { lat: 3.1294, lng: 101.6869, mode: 'KTM' },
  'MR1 KL Sentral (Monorail)': { lat: 3.1294, lng: 101.6869, mode: 'Monorail' },
  'KC01 Sentul': { lat: 3.1845, lng: 101.6885, mode: 'KTM' },
  'AG1 SP1 Sentul Timur': { lat: 3.1853, lng: 101.6895, mode: 'LRT' },
  'PY15 Jalan Ipoh': { lat: 3.1789, lng: 101.6852, mode: 'MRT' },
  'MRT Semantan': { lat: 3.1483, lng: 101.6615, mode: 'MRT' },
  'MRT Muzium Negara': { lat: 3.1462, lng: 101.6895, mode: 'MRT' },
  'KJ30 Ara Damansara': { lat: 3.1213, lng: 101.5738, mode: 'LRT' },
  'MRT Surian': { lat: 3.1495, lng: 101.6123, mode: 'MRT' },
  'KJ10 KLCC': { lat: 3.1578, lng: 101.7143, mode: 'LRT' },
  'PY21 Persiaran KLCC': { lat: 3.1546, lng: 101.7179, mode: 'MRT' },
  'KJ9 Ampang Park': { lat: 3.1608, lng: 101.7145, mode: 'LRT' },
  'PY20 Ampang Park': { lat: 3.1608, lng: 101.7145, mode: 'MRT' },
  'KTM Salak Selatan': { lat: 3.1000, lng: 101.6940, mode: 'KTM' },
  'SB1 Sunway Geo BRT': { lat: 3.0724, lng: 101.6066, mode: 'BRT' },
  'SB3 SunU Monash BRT': { lat: 3.0661, lng: 101.6072, mode: 'BRT' },
  'MRT Taman Connaught': { lat: 3.0678, lng: 101.7403, mode: 'MRT' },
  'MRT Mutiara Damansara': { lat: 3.1437, lng: 101.6178, mode: 'MRT' },
  'MRT Medan Tuanku': { lat: 3.1608, lng: 101.6956, mode: 'MRT' },
  'Bandar Tasik Selatan': { lat: 3.0557, lng: 101.7092, mode: 'LRT' },
  'KTM Bandar Tasik Selatan': { lat: 3.0557, lng: 101.7092, mode: 'KTM' },
  'MRT Kampung Selamat': { lat: 3.2030, lng: 101.6199, mode: 'MRT' },
  'MRT Taman Pertama': { lat: 3.0822, lng: 101.7387, mode: 'MRT' },
  'MRT Phileo Damansara': { lat: 3.1133, lng: 101.6334, mode: 'MRT' },
};

// Manually curated: which stations are near each listing (by listing id)
const LISTING_STATIONS = {
  'lst_001': ['Titiwangsa'],
  'lst_002': ['MRT Semantan'],
  'lst_003': ['MRT Phileo Damansara', 'MRT Semantan'],
  'lst_004': ['KJ15 KL Sentral', 'MR1 KL Sentral (Monorail)', 'KL Sentral'],
  'lst_005': ['KC01 Sentul', 'AG1 SP1 Sentul Timur', 'PY15 Jalan Ipoh'],
  'lst_006': ['MRT Semantan'],
  'lst_007': ['KJ30 Ara Damansara'],
  'lst_008': ['MRT Surian'],
  'lst_009': ['MRT Surian'],
  'lst_010': ['KJ10 KLCC', 'PY21 Persiaran KLCC'],
  'lst_011': ['KTM Salak Selatan'],
  'lst_012': ['SB1 Sunway Geo BRT', 'SB3 SunU Monash BRT'],
  'lst_013': ['MRT Taman Connaught'],
  'lst_014': ['MRT Mutiara Damansara'],
  'lst_015': ['MRT Medan Tuanku'],
  'lst_016': ['Bandar Tasik Selatan', 'KTM Bandar Tasik Selatan'],
  'lst_017': ['MRT Kampung Selamat'],
  'lst_018': ['MRT Taman Pertama'],
};

function haversine(a, b) {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
}

for (const listing of data.listings) {
  const stationNames = LISTING_STATIONS[listing.id] || [];
  listing.nearbyStations = stationNames.map(name => {
    const s = STATIONS[name];
    if (!s) { console.warn('Unknown station:', name); return null; }
    const distM = haversine({ lat: listing.lat, lng: listing.lng }, { lat: s.lat, lng: s.lng });
    return { name, mode: s.mode, distM, lat: s.lat, lng: s.lng };
  }).filter(Boolean).sort((a, b) => a.distM - b.distM);
  console.log(`${listing.id} ${listing.area.padEnd(16)} -> ${listing.nearbyStations.map(s => `${s.name}(${s.mode},${s.distM}m)`).join('; ') || 'none'}`);
}

fs.writeFileSync('data/listings.json', JSON.stringify(data, null, 2));
console.log('\nSaved curated nearbyStations to data/listings.json');

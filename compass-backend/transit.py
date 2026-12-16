"""
Geocoding via Nominatim and transit-station lookup via Overpass API.
Only considers MRT / LRT / BRT stations (bus excluded per Malaysian context).
"""
from __future__ import annotations
import math
import httpx
from typing import Optional
from models import GeocodeResponse, TransitInfo

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
OVERPASS_URL  = "https://overpass-api.de/api/interpreter"
HEADERS = {"User-Agent": "Compass-RentMe/1.0 (rentme@compass.app)"}

RAIL_SPEED_KMH = {
    "MRT": 42,
    "LRT": 36,
    "BRT": 26,
    "Monorail": 30,
}
WALK_SPEED_MS = 1.2   # metres per second


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    R = 6_371_000
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2) ** 2
    return 2 * R * math.asin(math.sqrt(a))


async def geocode_address(address: str) -> GeocodeResponse | None:
    params = {
        "q": address + ", Malaysia",
        "format": "json",
        "limit": 1,
        "addressdetails": 0,
    }
    async with httpx.AsyncClient(headers=HEADERS, timeout=15) as client:
        r = await client.get(NOMINATIM_URL, params=params)
        data = r.json()
    if not data:
        return None
    item = data[0]
    return GeocodeResponse(
        lat=float(item["lat"]),
        lng=float(item["lon"]),
        display_name=item.get("display_name", address),
    )


async def find_transit_stations(lat: float, lng: float, radius_m: int = 2000) -> list[dict]:
    """Return nearby MRT/LRT/BRT/Monorail stations via Overpass API."""
    query = f"""
[out:json][timeout:20];
(
  node["railway"="station"](around:{radius_m},{lat},{lng});
  node["railway"="halt"](around:{radius_m},{lat},{lng});
  node["station"="subway"](around:{radius_m},{lat},{lng});
  node["station"="light_rail"](around:{radius_m},{lat},{lng});
  node["amenity"="bus_station"]["name"~"BRT",i](around:{radius_m},{lat},{lng});
);
out body;
"""
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.post(OVERPASS_URL, data={"data": query})
        data = r.json()

    stations = []
    for el in data.get("elements", []):
        tags = el.get("tags", {})
        name = tags.get("name", "")
        if not name:
            continue
        st_lat, st_lng = el.get("lat"), el.get("lon")
        if not st_lat or not st_lng:
            continue

        line_type = _infer_line_type(tags)
        if line_type:
            stations.append({
                "name": name,
                "type": line_type,
                "lat": st_lat,
                "lng": st_lng,
                "dist_m": haversine_m(lat, lng, st_lat, st_lng),
            })

    stations.sort(key=lambda s: s["dist_m"])
    return stations


def _infer_line_type(tags: dict) -> str | None:
    """Infer MRT/LRT/BRT/Monorail from OSM tags."""
    name  = (tags.get("name", "") + " " + tags.get("network", "") + " " + tags.get("line", "")).lower()
    op    = tags.get("operator", "").lower()

    if "brt" in name:
        return "BRT"
    if "monorail" in name or "kl monorail" in name:
        return "Monorail"
    if "mrt" in name or "kajang" in name or "putrajaya" in name:
        return "MRT"
    if "lrt" in name or "kelana jaya" in name or "ampang" in name or "sri petaling" in name:
        return "LRT"
    if "rapid kl" in op or "prasarana" in op or "ktm" in op:
        if tags.get("railway") in ("station", "halt"):
            return "LRT"
    return None


async def calculate_transit_time(
    listing_lat: float,
    listing_lng: float,
    dest_lat: float,
    dest_lng: float,
    allowed_modes: list[str],
) -> TransitInfo | None:
    """
    Find nearest transit station to listing and to destination,
    then estimate total travel time.
    """
    origin_stations = await find_transit_stations(listing_lat, listing_lng)
    dest_stations   = await find_transit_stations(dest_lat, dest_lng)

    # Filter to allowed modes
    origin_stations = [s for s in origin_stations if s["type"] in allowed_modes]
    dest_stations   = [s for s in dest_stations   if s["type"] in allowed_modes]

    if not origin_stations or not dest_stations:
        return TransitInfo(
            origin_station="No station found",
            dest_station="No station found",
            station_type="N/A",
            walk_to_station_min=0,
            transit_min=0,
            walk_from_station_min=0,
            total_min=0,
            accessible=False,
        )

    o = origin_stations[0]
    d = dest_stations[0]

    walk_to   = (o["dist_m"] / WALK_SPEED_MS) / 60
    walk_from = (d["dist_m"] / WALK_SPEED_MS) / 60
    rail_dist = haversine_m(o["lat"], o["lng"], d["lat"], d["lng"])
    speed_kmh = RAIL_SPEED_KMH.get(o["type"], 35)
    transit_m = (rail_dist / 1000) / speed_kmh * 60

    total = walk_to + transit_m + walk_from

    return TransitInfo(
        origin_station=o["name"],
        dest_station=d["name"],
        station_type=o["type"],
        walk_to_station_min=round(walk_to, 1),
        transit_min=round(transit_m, 1),
        walk_from_station_min=round(walk_from, 1),
        total_min=round(total, 1),
        accessible=True,
    )

"""
LLM agent: searches web → extracts listings → scores + scam-checks them.
"""
from __future__ import annotations
import asyncio
import hashlib
import json
import re
import httpx
from typing import Optional
from models import LLMConfig, Listing, SearchRequest, SearchResponse, TransitInfo
from search import build_queries, ddg_search, fetch_page_text
from transit import geocode_address, calculate_transit_time

# ── price floors for scam detection (RM/month) ─────────────────────────────
SCAM_PRICE_FLOORS = {"single": 350, "medium": 500, "master": 700, "studio": 600, "whole_unit": 1000}
SCAM_KEYWORDS = [
    "deposit before viewing", "pay booking fee", "transfer first",
    "no viewing", "cannot view", "whatsapp first before visit",
    "oversea", "abroad", "key will be sent", "agent fee upfront",
]


# ── LLM helpers ─────────────────────────────────────────────────────────────

async def call_llm(config: LLMConfig, messages: list[dict], temperature: float = 0.2) -> str:
    payload = {
        "model": config.model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": 4096,
    }
    headers = {
        "Authorization": f"Bearer {config.api_key}",
        "Content-Type": "application/json",
    }
    async with httpx.AsyncClient(timeout=120) as client:
        r = await client.post(
            config.endpoint.rstrip("/") + "/chat/completions",
            json=payload,
            headers=headers,
        )
        r.raise_for_status()
    return r.json()["choices"][0]["message"]["content"]


def extract_json(text: str) -> Optional[object]:
    """Pull the first JSON object/array out of an LLM reply."""
    match = re.search(r"```(?:json)?\s*([\s\S]+?)```", text)
    if match:
        text = match.group(1)
    try:
        return json.loads(text.strip())
    except Exception:
        m = re.search(r"(\{[\s\S]+\}|\[[\s\S]+\])", text)
        if m:
            try:
                return json.loads(m.group(1))
            except Exception:
                pass
    return None


# ── extraction ───────────────────────────────────────────────────────────────

EXTRACT_SYSTEM = """\
You are a Malaysian rental listing extractor.
Given raw webpage text (from mudah.my, iproperty, propertyguru, or similar),
extract ALL rental listings you can find.

Return ONLY a JSON object: {"listings": [...]}

Each listing:
{
  "title": "...",
  "price": 1200,          // monthly RM, integer
  "room_type": "master",  // master | single | medium | studio | whole_unit
  "address": "...",
  "area": "...",          // e.g. "Chow Kit", "Bukit Bintang"
  "description": "...",
  "amenities": ["air-cond", "wifi", ...],
  "contact_phone": "60123456789",  // or null
  "contact_whatsapp": "60123456789",  // or null; prefer explicit WhatsApp
  "url": "...",
  "images": []            // list of absolute image URLs if visible
}

If price is not clearly stated, omit the listing.
Output ONLY the JSON block, no prose.
"""


async def extract_listings_from_pages(
    config: LLMConfig,
    pages: list[dict],  # [{url, title, text}]
) -> list[dict]:
    all_raw: list[dict] = []

    for page in pages:
        prompt = (
            f"URL: {page['url']}\n\nPage content:\n{page['text']}"
        )
        reply = await call_llm(
            config,
            [
                {"role": "system", "content": EXTRACT_SYSTEM},
                {"role": "user",   "content": prompt},
            ],
        )
        data = extract_json(reply)
        if isinstance(data, dict) and "listings" in data:
            for item in data["listings"]:
                item.setdefault("url", page["url"])
                item.setdefault("source_site", _domain(page["url"]))
                all_raw.append(item)
        elif isinstance(data, list):
            for item in data:
                item.setdefault("url", page["url"])
                item.setdefault("source_site", _domain(page["url"]))
                all_raw.append(item)

    return all_raw


# ── scam detection ────────────────────────────────────────────────────────────

def detect_scam(listing: dict) -> tuple[str, list[str]]:
    reasons: list[str] = []
    price = listing.get("price", 0)
    rtype = listing.get("room_type", "single")
    floor = SCAM_PRICE_FLOORS.get(rtype, 400)
    desc  = (listing.get("description", "") + " " + listing.get("title", "")).lower()

    if price and price < floor:
        reasons.append(f"Price RM{price} is well below typical market rate for a {rtype} room (floor RM{floor})")

    for kw in SCAM_KEYWORDS:
        if kw in desc:
            reasons.append(f'Suspicious phrase detected: "{kw}"')

    if reasons:
        return ("high" if len(reasons) >= 2 else "medium"), reasons
    return "low", []


# ── match scoring ─────────────────────────────────────────────────────────────

SCORE_SYSTEM = """\
You are a rental match evaluator.
Given a user's preferences and a listing's description + amenities,
score how well the listing matches (0.0–1.0) and list up to 3 match reasons.

Return ONLY JSON: {"score": 0.85, "reasons": ["has window", "metered electricity"]}
"""


async def score_listing(config: LLMConfig, preferences: str, listing: dict) -> tuple[float, list[str]]:
    if not preferences.strip():
        return 0.5, ["No specific preferences given"]
    snippet = (
        f"Title: {listing.get('title', '')}\n"
        f"Room type: {listing.get('room_type', '')}\n"
        f"Amenities: {', '.join(listing.get('amenities', []))}\n"
        f"Description: {listing.get('description', '')[:600]}"
    )
    reply = await call_llm(
        config,
        [
            {"role": "system", "content": SCORE_SYSTEM},
            {"role": "user",   "content": f"Preferences: {preferences}\n\nListing:\n{snippet}"},
        ],
        temperature=0.1,
    )
    data = extract_json(reply)
    if isinstance(data, dict):
        return float(data.get("score", 0.5)), data.get("reasons", [])
    return 0.5, []


# ── main orchestrator ─────────────────────────────────────────────────────────

async def run_search_agent(request: SearchRequest) -> SearchResponse:
    # 1. Geocode destination
    dest_geo = await geocode_address(request.destination)
    if not dest_geo:
        raise ValueError(f"Could not geocode destination: {request.destination}")

    # 2. Web search
    queries = build_queries(request.destination, request.budget_max, request.pax)
    search_results = await asyncio.get_event_loop().run_in_executor(
        None, ddg_search, queries, 6
    )

    # 3. Fetch page content (parallel, max 8 pages)
    pages_to_read = search_results[:8]
    texts = await asyncio.gather(*[fetch_page_text(p["url"]) for p in pages_to_read])
    pages = [
        {"url": pages_to_read[i]["url"], "title": pages_to_read[i]["title"], "text": texts[i]}
        for i in range(len(pages_to_read))
    ]

    # 4. LLM extract listings
    raw_listings = await extract_listings_from_pages(request.llm, pages)

    # 5. Budget filter
    raw_listings = [
        l for l in raw_listings
        if request.budget_min <= l.get("price", 0) <= request.budget_max
    ]

    # 6. Geocode + transit + scam + score (parallel per listing, cap at 12)
    raw_listings = raw_listings[:12]

    async def enrich(raw: dict) -> Listing | None:
        addr = raw.get("address") or raw.get("area") or request.destination
        geo  = await geocode_address(addr)
        if not geo:
            return None

        transit = await calculate_transit_time(
            geo.lat, geo.lng,
            dest_geo.lat, dest_geo.lng,
            request.transport_modes,
        )

        scam_risk, scam_reasons = detect_scam(raw)
        score, reasons          = await score_listing(request.llm, request.preferences, raw)

        return Listing(
            id=hashlib.md5(raw.get("url", addr).encode()).hexdigest()[:10],
            title=raw.get("title", "Rental Room"),
            price=raw.get("price", 0),
            room_type=raw.get("room_type", "single"),
            address=raw.get("address", addr),
            area=raw.get("area", ""),
            lat=geo.lat,
            lng=geo.lng,
            description=raw.get("description", ""),
            amenities=raw.get("amenities", []),
            contact_phone=raw.get("contact_phone"),
            contact_whatsapp=raw.get("contact_whatsapp"),
            url=raw.get("url", ""),
            images=raw.get("images", []),
            scam_risk=scam_risk,
            scam_reasons=scam_reasons,
            match_score=score,
            match_reasons=reasons,
            transit=transit,
            source_site=raw.get("source_site", ""),
        )

    enriched = await asyncio.gather(*[enrich(r) for r in raw_listings])
    listings = [l for l in enriched if l is not None]

    # Sort: high scam risk last, then by match_score desc
    listings.sort(key=lambda l: (1 if l.scam_risk == "high" else 0, -l.match_score))

    summary = (
        f"Found {len(listings)} listings near {request.destination} "
        f"within RM{request.budget_min}–{request.budget_max}/month."
    )

    return SearchResponse(
        destination_lat=dest_geo.lat,
        destination_lng=dest_geo.lng,
        listings=listings,
        summary=summary,
    )


def _domain(url: str) -> str:
    m = re.match(r"https?://(?:www\.)?([^/]+)", url)
    return m.group(1) if m else url

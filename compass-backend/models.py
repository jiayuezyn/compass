from pydantic import BaseModel
from typing import Optional


class LLMConfig(BaseModel):
    endpoint: str
    api_key: str
    model: str


class SearchRequest(BaseModel):
    destination: str
    transport_modes: list[str]  # ["MRT", "LRT", "BRT"]
    budget_min: int
    budget_max: int
    pax: int
    preferences: str
    llm: LLMConfig


class TransitInfo(BaseModel):
    origin_station: str
    dest_station: str
    station_type: str  # MRT / LRT / BRT
    walk_to_station_min: float
    transit_min: float
    walk_from_station_min: float
    total_min: float
    accessible: bool


class Listing(BaseModel):
    id: str
    title: str
    price: int
    room_type: str
    address: str
    area: str
    lat: float
    lng: float
    description: str
    amenities: list[str]
    contact_phone: Optional[str] = None
    contact_whatsapp: Optional[str] = None
    url: str
    images: list[str]
    scam_risk: str          # "low" | "medium" | "high"
    scam_reasons: list[str]
    match_score: float      # 0.0 – 1.0
    match_reasons: list[str]
    transit: Optional[TransitInfo] = None
    source_site: str


class SearchResponse(BaseModel):
    destination_lat: float
    destination_lng: float
    listings: list[Listing]
    summary: str


class GeocodeResponse(BaseModel):
    lat: float
    lng: float
    display_name: str

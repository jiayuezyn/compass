export type TransportMode = 'MRT' | 'LRT' | 'BRT';
export type ScamRisk = 'low' | 'medium' | 'high';
export type RoomType = 'master' | 'single' | 'medium' | 'studio' | 'whole_unit';

export interface LLMConfig {
  endpoint: string;
  apiKey: string;
  model: string;
  backendUrl: string;
}

export interface TransitInfo {
  origin_station: string;
  dest_station: string;
  station_type: string;
  walk_to_station_min: number;
  transit_min: number;
  walk_from_station_min: number;
  total_min: number;
  accessible: boolean;
}

export interface Listing {
  id: string;
  title: string;
  price: number;
  room_type: RoomType;
  address: string;
  area: string;
  lat: number;
  lng: number;
  description: string;
  amenities: string[];
  contact_phone?: string;
  contact_whatsapp?: string;
  url: string;
  images: string[];
  scam_risk: ScamRisk;
  scam_reasons: string[];
  match_score: number;
  match_reasons: string[];
  transit?: TransitInfo;
  source_site: string;
}

export interface SearchParams {
  destination: string;
  transportModes: TransportMode[];
  budgetMin: number;
  budgetMax: number;
  pax: number;
  preferences: string;
}

export interface SearchResult {
  destination_lat: number;
  destination_lng: number;
  listings: Listing[];
  summary: string;
}

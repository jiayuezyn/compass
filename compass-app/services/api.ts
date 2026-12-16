import axios from 'axios';
import type { LLMConfig, SearchParams, SearchResult } from '../types';

function client(backendUrl: string) {
  return axios.create({ baseURL: backendUrl.replace(/\/$/, ''), timeout: 120_000 });
}

export async function searchRooms(
  config: LLMConfig,
  params: SearchParams,
): Promise<SearchResult> {
  const { data } = await client(config.backendUrl).post<SearchResult>('/api/search', {
    destination: params.destination,
    transport_modes: params.transportModes,
    budget_min: params.budgetMin,
    budget_max: params.budgetMax,
    pax: params.pax,
    preferences: params.preferences,
    llm: {
      endpoint: config.endpoint,
      api_key: config.apiKey,
      model: config.model,
    },
  });
  return data;
}

export async function geocodeAddress(
  backendUrl: string,
  address: string,
): Promise<{ lat: number; lng: number; display_name: string }> {
  const { data } = await client(backendUrl).get('/api/geocode', {
    params: { address },
  });
  return data;
}

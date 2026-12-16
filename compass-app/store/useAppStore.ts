import { create } from 'zustand';
import type { LLMConfig, SearchParams, SearchResult, Listing } from '../types';

interface AppState {
  config: LLMConfig;
  search: SearchParams;
  result: SearchResult | null;
  selectedListing: Listing | null;
  loading: boolean;
  error: string | null;

  setConfig: (c: Partial<LLMConfig>) => void;
  setSearch: (s: Partial<SearchParams>) => void;
  setResult: (r: SearchResult | null) => void;
  setSelectedListing: (l: Listing | null) => void;
  setLoading: (v: boolean) => void;
  setError: (e: string | null) => void;
}

export const useAppStore = create<AppState>((set) => ({
  config: {
    endpoint: '',
    apiKey: '',
    model: '',
    backendUrl: 'http://10.0.2.2:8000',  // Android emulator → localhost
  },
  search: {
    destination: '',
    transportModes: ['MRT', 'LRT'],
    budgetMin: 500,
    budgetMax: 1500,
    pax: 1,
    preferences: '',
  },
  result: null,
  selectedListing: null,
  loading: false,
  error: null,

  setConfig:          (c) => set((s) => ({ config: { ...s.config, ...c } })),
  setSearch:          (v) => set((s) => ({ search: { ...s.search, ...v } })),
  setResult:          (r) => set({ result: r }),
  setSelectedListing: (l) => set({ selectedListing: l }),
  setLoading:         (v) => set({ loading: v }),
  setError:           (e) => set({ error: e }),
}));

# System test findings — 2026-12-16 (JY's real rental brief)

Suite: `tests/system-test/run.mjs` (adapted jy-system-test-report: requirement personas as
roles, API-first). Report: `out/report.html` (self-contained, screenshots embedded).
Server: local, `PORT=3999`, real web gather (no mocks), LLM = glm-5.2 via `.env`.

## Totals: 8/8 PASS — with 3 findings worth fixing

| id | role | condition | result |
|---|---|---|---|
| JY-01 | room-seeker (own bathroom, RM500–1000, walk to MRT) | happy | PASS (1 result, 45s) |
| JY-02 | whole-unit-seeker (3+ rooms, ≤RM2000) | happy | PASS (6 results) |
| JY-03 | room-seeker (Manglish) | happy | PASS — parse-intent: `bathroom=attached`, `electric=metered`, `avoids=[sharing]` |
| JY-04/05 | — | negative | PASS — 400s with helpful anchor-naming errors |
| JY-06 | room-seeker | boundary (RM100 budget) | PASS — honest 1 result, correctly scam-flagged `likely_scam`, no fabricated listings |
| JY-07 | whole-unit-seeker | boundary (walk mode, area anchor) | PASS |
| JY-08 | room-seeker | UI end-to-end | PASS — form → stream → "1 rooms found" card + map (screenshots in report) |

## Findings (ranked)

1. **MAJOR — aggregate/search pages pass through as listings.** JY-02/JY-07 results include
   "31 unit(s) of Apartments for Rent in Bukit Bintang", "Search 1,674 houses…",
   "Find a room for rent or list rooms…" — category pages with no price, scores 8–43.
   The `looksLikeRealListing`/`mergeStructured` gates (search.test.js covers them) evidently
   don't gate the agentic-LLM extraction path. Fix: run every agentic result through the
   same real-listing gate before scoring.

2. **MAJOR — commute can't run on most results: "Listing has no coordinates".** Generic-path
   listings carry no lat/lng and nothing geocodes them; the 3-tier fetcher only gets geo
   from site scrapers (off by default) or a listing's own JSON-LD. One result with coords
   (Carousell) got a real commute: **12 min @ Bukit Bintang MRT**. Fix: geocode extracted
   listings (Nominatim on `area` text) before the commute step, or prefer geo-carrying
   results in ranking.

3. **MINOR — result `source` labels**: `source: "cache"` appears alongside `cacheHit: false`
   (JY-01/02/06/07). Confusing labeling between the 30-min request cache and the
   freshness-verified cache — one concept, two flags, no doc of which wins.

## What the test proved

- One-shot works end to end: free text → criteria → gather (propertyguru, iproperty, mudah,
  roomz, carousell via generic path) → score → commute → scam, in 5–60s per search.
- Manglish requirements parse correctly and deterministically (JY-03).
- No fabricated listings anywhere — every result carries a real `sourceUrl`; thin results
  are reported thin (JY-06: budget RM100 → thin + scam-flagged, honest).
- Re-run: `ONLY=<ids> node tests/system-test/run.mjs` (server at BASE_URL, default :3999).

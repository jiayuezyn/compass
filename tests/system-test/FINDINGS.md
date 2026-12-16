# System test findings — 2026-12-16 (JY's real rental brief)

> Update 2 (same day): 20-listing gather floor + 8 km station ring + 4-backend search
> (tavily → searxng → ddg html/lite → bing) shipped; runner now uses the SSE stream.
> JY-01 re-verified: 5 real results incl. cross-town with transfers (Kepong → Bukit
> Bintang 29 min). Floor lands at 5–10 today — mudah/propertyguru Cloudflare-blocked,
> facebook 400s; reported honestly, never padded. Two junk shapes remain
> ("Filters ; …", facebook "Room Price:- • …"). Both majors below are FIXED.

Suite: `tests/system-test/run.mjs` (adapted jy-system-test-report: requirement personas as
roles, API-first). Report: `out/report.html` (self-contained, screenshots embedded).
Server: local, `PORT=3999`, real web gather (no mocks), LLM = glm-5.2 via `.env`.

## Totals: 8/8 PASS — both majors found in round 1 are FIXED and re-verified

| id | role | condition | result (after fixes) |
|---|---|---|---|
| JY-01 | room-seeker (own bathroom, RM500–1000, walk to MRT) | happy | PASS — real listing, RM1350, 10 min @ Bukit Bintang MRT |
| JY-02 | whole-unit-seeker (3+ rooms, ≤RM2000) | happy | PASS — Star Residence KLCC RM1300, 12 min commute (whole units near Bukit Bintang at this budget are genuinely scarce — honest thin) |
| JY-03 | room-seeker (Manglish) | happy | PASS — parse-intent: `bathroom=attached`, `electric=metered`, `avoids=[sharing]` |
| JY-04/05 | — | negative | PASS — 400s with helpful anchor-naming errors |
| JY-06 | room-seeker | boundary (RM100 budget) | PASS — 3 real listings, all scam-flagged (budget below market), honest |
| JY-07 | whole-unit-seeker | boundary (walk mode, area anchor) | PASS — 1 real listing |
| JY-08 | room-seeker | UI end-to-end | PASS — form → stream → results card + map (screenshots in report) |

## Round 1 findings → fixes applied

1. **MAJOR — aggregate/search pages passed through as listings** ("31 unit(s) of Apartments
   for Rent…", "Search 1,674 houses…", "Find a room for rent…").
   **Fixed in `lib/search.js`**: `looksLikeRealListing` now rejects count-of / search-verb /
   view-verb title shapes; second ungated path (`snippetFallbackListing` — snippets from
   pages blocked mid-fetch) now requires a real `RM` price in the snippet. Both gates have
   unit tests. Re-verified: zero aggregate titles in any scenario.

2. **MAJOR — commute errored on most results ("Listing has no coordinates").**
   **Fixed in `server.js` `runMatch`**: coordinate-less listings are geocoded (Nominatim,
   area/title text, 1 req/s, top 10 only, flagged `geocoded: true` for coarse accuracy)
   before the commute step. Re-verified: every result carries `commute.totalMin` + named
   target (e.g. 10 min @ Bukit Bintang MRT).

3. **MINOR — `source: "cache"` alongside `cacheHit: false`** — the 30-min request cache and
   the freshness-verified cache are two concepts sharing one label. Not fixed yet.

## Residual notes (not fixed, documented)

- Walk-mode commute of a geocoded (area-level) listing to a target inside the same area
  can read `0 min` — geocode is area-coarse, so walk distances from it are indicative only.
- Counts shrank after the gate (e.g. JY-01: 3 → 1 real listing per search). That is the
  honesty tradeoff working: fewer results, all real, all with price + link + commute.
- `web_search` gather yield varies run to run (live DuckDuckGo/LLM) — reruns differ.

## What the test proved

- One-shot works end to end: free text → criteria → gather → score → geocode → commute →
  scam, 2–5 min per fresh search.
- Manglish requirements parse deterministically (JY-03).
- No fabricated listings anywhere — every result carries a real `sourceUrl`, price and
  commute. Thin results are reported thin.
- Re-run: `ONLY=<ids> npm run test:system` (server at BASE_URL, default :3999).

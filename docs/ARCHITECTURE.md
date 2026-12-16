# Architecture — one owner per concept

Rule: every concept has exactly one owning module. If a concept shows up in two places, one of them is wrong.

## Ownership table (Node web app — `server.js` + `lib/`)

| Concept | Owner | Notes |
|---|---|---|
| Search pipeline (gather → score → commute → scam → rank) | `server.js` `runMatch()` | JSON and SSE callers share it — they can never drift. Routes are thin. |
| Listing gathering | `lib/search.js` `gatherListings()` | Cache → agentic → pipeline fallback, in that order. Only this file decides *where* listings come from. |
| Per-site scraping | `lib/scrapers/index.js` registry | Site-specific scrapers for iProperty/PropertyGuru/Carousell/EdgeProp/roomgrabs/ibilik. OFF by default (`COMPASS_SITE_SCRAPERS`); `findScraperForUrl()` returns null when off, so no caller needs to know. Mudah is ToS-blocked (`isTosBlockedForAutomation`) and never scraped. |
| Generic web search (SearXNG/Tavily/DuckDuckGo priority) | `lib/search.js` `webSearch()` | One function; the SEARXNG_URL upgrade benefits every caller. |
| Page fetching + block detection + cookie attach | `lib/search.js` `fetchListingPage()` / `fetchListingDetail()` | 3-tier: fetch → JS-shell render → FlareSolverr. Credentials attach is inside the fetch path, not per-caller. |
| Saved site cookies | `lib/credentials.js` | Only writer of the encrypted cookie store. |
| Free-text → criteria | `server.js` `parseExpectations()` (rule fallback `ruleParseExpectations`) | Every consumer takes the criteria object; nobody re-parses free text. |
| Rule scoring | `server.js` `ruleMatchScore()` | Pure function; the LLM scorer (`llmMatchOne`) fills/overrides, never duplicates. |
| Commute / transit distance | `lib/evaluate.js` + `lib/transit.js` (+ `lib/gtfs.js`) | Station discovery (Overpass) + walking legs (OSRM). One module; commute appears in results only via `computeCommute*`. |
| Scam heuristics | `lib/evaluate.js` `scamCheck()` | Price floors + keyword patterns live here only. |
| Persistence (searches, interactions, preferences, briefs, alerts) | `lib/preferences.js` | All SQL for user-facing state. |
| Monitor / alerts (agent mode) | `lib/monitor.js` + `lib/alerts.js` + `lib/brief.js` | Only writer of alert history. |
| Rendering UI state to the browser | `public/` (vanilla JS) + `lib/render.js` (server-side HTML fragments) | — |

## Ownership table (Python API — `compass-backend/`, serves the Expo app)

| Concept | Owner |
|---|---|
| Search agent (DDG search → LLM extract → score) | `agent.py` |
| Transit station lookup + timing | `transit.py` |
| Request/response models | `models.py` |
| LLM calls | `agent.py` `call_llm()` only |

The Python API and the Node app deliberately do not share code: the Node app is the full
product; the Python API is the thin gather+score service for the mobile app. Duplicated
logic between them (scam keywords, price floors) is accepted duplication across language
boundaries — the alternative (one service for both) is a future decision, not a refactor
to do now. See `docs/AGENT_DRIVEN.md` for how agents consume these.

## The one-shot property

`POST /api/match` takes free text + a location anchor and returns ranked, commute-checked,
scam-checked results in one call. That property is what makes Compass drivable from any
coding agent (see `agent-skill/compass/SKILL.md`): the agent's harness handles sessions and
bot walls; Compass handles custom requirements + distance.

# Compass 🧭

**Find good rooms to rent in Malaysia (Klang Valley).** Compass is an information-gathering agent that searches the web for rental listings, reads each one with an LLM, matches them against your expectations, computes transit commute times, and flags scams — all in one view, with every step streamed live as it happens.

## What it does

**Agent-driven:** Compass runs headless as a plain HTTP API, so any coding agent (Claude Code, Codex, Cursor, Aider, pi) can drive it — one-shot matching + transit distance, or hand it pages your agent fetched with its own browser. See [docs/AGENT_DRIVEN.md](docs/AGENT_DRIVEN.md) and install `agent-skill/compass/SKILL.md` into your agent.

1. **Gathers listings live** — the LLM agent drives the web search itself via tool-calling: it searches DuckDuckGo, fetches pages, and extracts structured data. No external search API key needed (works with any LLM that supports function calling, e.g. GLM-4.5+, GPT-4o, Claude).
2. **Optional site scrapers, off by default** — dedicated scrapers for iProperty, PropertyGuru, Carousell and EdgeProp exist but are **disabled by default** (`COMPASS_SITE_SCRAPERS=on` to enable) since those sites' terms may forbid automated access. The generic web-search path is the default. Personal use only — respect each site's terms. Mudah is never scraped (ToS).
   **This is a deliberate product decision, not a temporary state**: the generic path (agentic search → DuckDuckGo/SearXNG → fetch → extract) is the default experience, and it works. The scrapers exist for the owner's personal use where terms permit.
3. **Renders JS-heavy pages when needed** — a headless-Chromium fallback kicks in only when a fetched page turns out to be an empty JS shell, so single-page-app listings still get scraped.
4. **Streams live progress** — every search query, page fetch, scrape, and score pops into a live panel in the UI as the agent works, via Server-Sent Events.
5. **Matches** your free-text expectations (Manglish OK) against each listing — "dont want shared bathroom lah, want metered electric la"
6. **Discovers convenient commute targets from OpenStreetMap** — destination is optional; give a transit line or area (or nothing at all) and Compass finds the nearby/major interchanges to route against.
7. **Computes transit commute** (MRT/BRT/LRT/Monorail/KTM only — **bus excluded**) from each room to the best matching target
8. **Flags scams** — below-market pricing, booking-fee requests, overseas-owner patterns, high-pressure tactics
9. **Handles login-gated sites** — save a site's cookies once in the "Site logins" panel and Compass uses them on every fetch to that site, surfacing a clear prompt when a site needs it
10. **Runs proactively** — set a standing "brief" once and Compass gathers + scores listings on a schedule, alerting only on new matches
11. **Visualizes** everything on one map with commute-time labels
12. **Logs everything** — every search, LLM call, scrape, commute computation, and scam check is logged for transparency

## Quickstart

```sh
cp .env.example .env                                  # optional LLM config; works keyless too
cp searxng/settings.example.yml searxng/settings.yml  # only if you use docker compose
docker compose up                                     # web :3000 + python API :8000 + searxng :8080
# or without Docker:
npm install && npm start                              # web app on :3000
```

Then: open http://localhost:3000, or drive it from the shell:

```sh
curl -s -X POST localhost:3000/api/match -H 'content-type: application/json' \
  -d '{"freeText": "master room below RM900, metered electric", "area": "Petaling Jaya"}'
```

## Deploy (Render)

One click: Render → New → Blueprint → this repo. A `render.yaml` is included
(Docker runtime, health check `/api/health`, Starter plan — the JS-render tier
needs 2 GB). Set `LLM_API_KEY` in the dashboard for the full agentic gather;
the demo degrades gracefully without it. Keep the URL semi-private — this is a
personal-use tool, not a hosted service.

## Agent-driven mode

See [docs/AGENT_DRIVEN.md](docs/AGENT_DRIVEN.md) — the short version: run the stack, install
`agent-skill/compass/SKILL.md` into your coding agent, and the agent handles sessions/bot
walls with its own browser while Compass does matching + distance + scam checks in one shot.

## Architecture: Agent-as-Brain

Compass does **not** store listings. It gathers them on-demand, evaluates them, and presents results. What gets saved:

- **Searches** — every query + parsed criteria + result count
- **Interactions** — listings viewed / saved / rejected (with match score at the time)
- **Preferences** — aggregated signals for future collaborative filtering
- **Briefs / seen listings / alerts** — the standing intent for agent mode (below), a dedup fingerprint of every listing the monitor has evaluated, and a history of alerts sent
- **Site logins** — per-site cookies for auth-aware fetching (encrypted, never logged)

### The search pipeline: `/api/match` → `runMatch`

`POST /api/match` (`server.js`) runs one shared pipeline (`runMatch`) whether the request is a plain JSON call or an SSE stream:

1. **Parse** — free text → structured criteria (LLM if configured, rule-based regex otherwise; `parseExpectations`).
2. **Discover convenient places** (`findConvenientPlaces` in `lib/evaluate.js`) — queries OpenStreetMap (Overpass) to find the commute/search targets. `destination` is now **optional**: the request needs at least one of `destination {lat,lng}`, `area` (a place name), `line` (a transit line name), or `transportMode`. Four cases, checked in priority order:
   - **hard destination given** — stations within 1 km plus wider interchanges within 4 km, interchanges ranked first.
   - **line given** (e.g. `"Kelana Jaya"`) — stations whose OSM tags match that line, within a Klang Valley bounding box.
   - **area given** (e.g. `"Petaling Jaya"`) — Nominatim-geocodes the area, then all stations in its bounding box.
   - **none given** — the default major Klang Valley interchanges (KL Sentral, Bandar Tasik Selatan, etc.).
   - car/walk modes don't use station discovery — they fall back to the hard destination or the area centroid, or skip commute rather than invent a target.
   - "Interchange" is inferred by grouping same-named station nodes within 250 m and counting distinct network/line tags across the group — real Malaysian rail nodes usually carry one network per node even at true interchanges, so co-located same-name nodes are treated as one place.
3. **Gather** (`gatherListings` in `lib/search.js`) — see below.
4. **Filter** by budget/pax, then **rule-score** every candidate (`ruleMatchScore`), then **LLM-enrich** only the top 3 in parallel (keeps search fast even with a slow LLM).
5. **Compute commute** for the top results against the discovered convenient-place set (`computeCommuteCached` → `computeCommute`) — for each listing, the nearest/fastest target wins; the result names which target (`commute.target`).
6. **Scam-check** each result (`scamCheck`).
7. **Log** the search (`prefs.logSearch`) and return `{ criteria, convenientPlaces, results[], authPrompts[], ... }`.

Backward compatibility: a caller that only sends a hard `destination {lat,lng}` behaves exactly as before (stations near that point), and the response shape is unchanged — the convenient-places/`authPrompts` fields are additive.

### The gather layer (`lib/search.js`)

`gatherListings()` tries, in order:

1. **Cache** — a 30-minute cache (`prefs.getCache`/`setCache`) keyed on the full input shape (destination/area/line/transportMode/budget/pax/freeText), so different input shapes never collide.
2. **Agentic search** (`agenticGather`, only if an LLM key is configured) — the LLM drives the entire gathering loop itself via `callLLMWithTools` (`lib/llm.js`, capped at 16 steps), choosing between two speeds per site: the fast path (`web_search(query)` finds URLs, `fetch_page(url)` reads them, capped at 3 searches / 6 fetches — `fetch_page` goes through the same 3-tier `fetchListingDetail` dispatcher described below, so the agent benefits from dedicated scrapers and headless rendering too), or — only when the fast path isn't working (a site's URLs are blocked, or it keeps landing on a category page instead of a real listing) — an **interactive browse session** (`lib/browse.js`): `browse_open(url)` opens a real (stealth) browser page and returns its text plus a numbered list of every clickable/typeable element on it (the LLM can't see the page, only this list — same concept as [browser-use](https://github.com/browser-use/browser-use), the leading open-source browser-automation agent); `browse_click(index)`/`browse_type(index, text, submit)`/`browse_scroll()` let it actually operate the site's own search box and click into one real listing the way a human would; `browse_read()` saves the current page for extraction once it looks like a single listing, not a list of many. One persistent page per agentic-gather run, closed when the run ends regardless of outcome. After browsing, listings from both paths are extracted sequentially (`extractFromFetchedPages`) to avoid overloading the LLM endpoint.
3. **Deterministic pipeline fallback** (`pipelineGather`, used when no LLM is configured or the agentic pass returns nothing) — Tavily (if `TAVILY_API_KEY` set) or DuckDuckGo HTML search → filter to property-domain/rental-looking results → `fetchListingDetail` each → LLM-extract (if configured) or a snippet-based heuristic listing.

No seed-data fallback: a thin or empty live result is returned as-is (`source: 'live'`, possibly 0-2 listings) rather than padded with fabricated placeholder listings — every listing that reaches a user has a real `sourceUrl`. (There used to be one, appending `data/listings.json`'s fake listings — no `sourceUrl`, invented WhatsApp numbers — whenever live results were thin; removed once that was clearly firing on a large share of real searches, silently mixing fabricated rooms into results with no way to tell them apart in the UI.)

### The 3-tier fetch: `fetchListingDetail(url)`

A single dispatcher used by the agent's `fetch_page` tool, the pipeline fallback, and `/api/paste-listing` — any URL, known site or not, static or JS-rendered, goes through the same tiers:

- **Tier 1 — dedicated cheerio scraper.** If the URL host matches a known site (`lib/scrapers/`: `iproperty.js`, `propertyguru.js`, `carousell.js`, `edgeprop.js`, `roomgrabs.js`), the matching scraper runs against the fetched HTML, trying JSON-LD → an embedded Next.js `__NEXT_DATA__` state tree (`_shared.js` walks it) → DOM selectors, in that order, returning structured fields (price, area, room type, description, etc.). A scraper returns `null` (falls through to tier 2) if it finds nothing meaningful. Scraped fields win over the LLM's own extraction of the same page (`mergeStructured` — scraper fields override, the LLM fills whatever's missing).
- **Tier 2 — static fetch + generic extraction.** `rawFetchHtml` fetches the page (attaching a stored site cookie if one exists), `extractTextFromHtml` strips scripts/styles/tags down to clean text, and that text is handed to the LLM extractor (or a snippet-based fallback with no LLM).
- **Tier 3 — Playwright headless render**, only engaged when tier 2's output `looksLikeJsShell(html, text)`: either a `<div id="root|app|__next|___gatsby">` SPA mount with under 400 chars of extracted text and no listing keyword, or a generic text-to-HTML ratio under 5% with under 500 chars and no listing keyword. When triggered (and Playwright is installed, and the site isn't ToS/robots-blocked — see below), a shared headless Chromium instance (`lib/render.js`) navigates with a desktop user-agent, waits for `domcontentloaded` then best-effort `networkidle` (max 8s), does one scroll-to-bottom nudge for lazy-loaded content, and returns the rendered HTML for the same tier-1/tier-2 extraction to run against. Rendered results are cached 30 minutes by URL (`render_<md5>` cache key) so a repeat fetch never re-renders. Playwright is required lazily (`try { require('playwright') } catch`) — if it isn't installed, tier 3 is simply unavailable and tiers 1-2 keep working; the server still boots clean either way.

Before any tier-3 render: `lib/scrapers/index.js` checks an explicit ToS-blocked list (Mudah.my — see below) and `lib/robots.js` checks the host's `robots.txt` (longest-match Allow/Disallow against Compass's own UA token, 1-hour cache, fails open on unreachable/missing robots.txt). Either blocking it falls back to the tier-2 text instead of rendering.

**Escalation when a page is explicitly BLOCKED (not just a JS shell).** A page that comes back Cloudflare-challenged or with a since-rejected stored cookie (`fetchListingPage`'s `blocked.kind` of `'bot'`/`'expired'` — see below; `'login'`-kind blocks are excluded, no browser automation gets past an actual auth wall) gets escalated too, same ToS/robots checks: (1) the tier-3 headless Chromium above — stealth-patched via `playwright-extra` + `puppeteer-extra-plugin-stealth` (patches `navigator.webdriver`, the headless UA string, missing plugin arrays, etc. that make vanilla headless Chromium easy to fingerprint) and prefers a real installed Chrome binary (`channel: 'chrome'`, falling back to Playwright's own bundled Chromium build when real Chrome isn't installed) since a real Chrome binary carries a less-automation-flagged fingerprint even with the stealth patches — tried first since it's in-process and fast; (2) if that still comes back blocked (or Playwright isn't available), a self-hosted [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr) instance (optional, `FLARESOLVERR_URL` — a separate Docker service purpose-built for solving Cloudflare challenges, `undetected-chromedriver` under the hood) gets one last try. Either succeeding returns `tier: 3, unblocked: true`; both failing returns the original block info, no worse than not trying.

### Auth-aware fetching (site logins)

Some sites gate listings behind a login or a bot-protection challenge. `lib/credentials.js` stores a cookie string per site in SQLite (`site_credentials`), encrypted at rest with AES-256-GCM using a key auto-generated on first run at `data/.cred.key` (file mode `0600`). The cookie value is never returned by any API response or written to any log line — only `site` and `updatedAt` metadata leaves the module (`GET /api/credentials`).

`fetchListingPage` (`lib/search.js`) attaches the stored cookie as a `Cookie` header when fetching a known site, then runs `scrapers.detectBlocked(html, status)` — a set of regex signatures for Cloudflare/bot-protection interstitials (`Just a moment`, `challenges.cloudflare.com`, etc.) and login-wall copy ("log in to view this listing"). A blocked fetch is surfaced up through `gatherListings` as `authPrompts: [{site, kind, reason}]`, deduped per run, so the frontend can show "iProperty needs login — add your cookies in Site logins" instead of silently failing or returning junk to the LLM.

The **Site logins** modal (`public/index.html` / `public/app.js`) lists every known site (`GET /api/credentials`, backed by `lib/scrapers/index.js`'s `KNOWN_SITES`), lets the user paste a cookie string per site (`POST /api/credentials`), and clear it (`DELETE /api/credentials/:site`). An amber dot on the header button and a dismissible banner on the results page surface any `authPrompts` returned by the last search.

### Live search progress (SSE)

`POST /api/match` streams when the request sends `Accept: text/event-stream` (the frontend always does this via `streamSSE` in `public/app.js`, since `EventSource` can't POST a body — it parses the raw SSE frame stream by hand instead). The mechanism: `lib/logger.js` keeps a pub-sub subscriber set (`logger.onEntry`); the SSE handler in `server.js` subscribes for the duration of the request, filters to the `search`/`match`/`llm`/`commute`/`scam` log categories, and forwards each entry as a `step` SSE event. When `runMatch` resolves, a final `result` event carries the exact same payload the plain-JSON path returns. Non-SSE clients (no matching `Accept` header) get the traditional single JSON response. The frontend renders each `step` event as a pop-in line in a live "Searching…" panel, then swaps to the map/list view on `result`.

### Transit commute computation (`lib/evaluate.js`)

`computeCommute`/`computeCommuteCached` accept either a single legacy `dest {lat,lng,name}` or an array of convenient-place targets. For transit mode, it walks (via OSRM, `osrmWalk`, with a haversine-based fallback if OSRM is unreachable) from the listing to its nearest station, rides the estimated rail segment (`estimateRailRide`) and walks from the target's station to the target — picking whichever target in the set gives the lowest total time. Car/walk modes route directly via OSRM. Only MRT/BRT/LRT/Monorail/KTM count as transit stations — buses are excluded.

**Real rail-network graph + Dijkstra (`lib/graph.js`, `lib/gtfs.js`).** The ride segment isn't a distance-and-speed guess: `buildRailGraph` turns the GTFS feed's own timetable (`stop_times.txt` — every trip's real arrival/departure per stop, in `stop_sequence` order) into a weighted graph (nodes = GTFS `stop_id`, ride edges = real inter-station minutes from the timetable, transfer edges = a fixed penalty between stop_ids that share a station name). `estimateRailRide` runs Dijkstra (`gtfs.shortestRailMinutes`, multi-source over every platform a station name maps to) between the candidate origin/destination stations and only falls back to the haversine+speed heuristic when the graph isn't ready yet or a station has no GTFS match (nearest-stop-within-400m coordinate fallback is tried first).

**Official GTFS overlay (`lib/gtfs.js`).** Which line(s) a station belongs to — the input to interchange detection and same-line-vs-transfer routing above — is resolved from Malaysia's official open-data GTFS static feed (`api.data.gov.my/gtfs-static/prasarana?category=rapid-rail-kl`) whenever a station name matches one in it, falling back to the OSM-tag heuristics (`inferMode`/`canonicalizeNetworkName`) otherwise. The feed is the operator's own station→line data, so it catches interchanges and line names OSM tagging alone tends to miss or get inconsistent. Fetched once at boot and refreshed daily in-memory (`warmGtfsCache`); if it's ever unreachable, everything just runs on OSM-only detection exactly as before this existed — no hard dependency.

**"Destination too far?" nearby-area recommendations.** If every result's transit commute comes back ≥60 minutes (`TOO_FAR_MIN`) or uncomputable, `recommendNearbyAreas` fans out along the destination's own rail line(s) (via the same GTFS/OSM line data) and ranks other stations reachable within 45 minutes, returned as `recommendedAreas` on the `/api/match` response — surfaced in the UI as a banner of clickable areas instead of a page of impractical commute times.

**Multi-destination mode (`computeCommuteMulti`).** `POST /api/match` also accepts `destinations: [{lat,lng,name}, ...]` — 2+ *hard* destinations (e.g. two people commuting to different offices), each scored independently per listing (not a "closest one wins" target set like the convenient-places array above). The combined ranking score is the **worst-case** commute across all destinations (sum as a tiebreak) — a listing great for one person and terrible for another loses to one that's merely decent for both, since the point is finding somewhere fair/central, not somewhere that flatters an average.

### Agent mode: proactive monitoring

On top of the on-demand search above, Compass can run as a standing agent: you tell it your renting intent **once** (a "brief" — this still requires a hard `destination {lat,lng}`, unlike the on-demand search above), start the monitor, and it gathers + scores listings on a schedule while you're away — alerting only on new matches.

1. **Set a brief** — `POST /api/brief` with `{ destination{name,lat,lng}, budget, pax, transportMode, freeText, moveDate?, nonNegotiables[] }`. Stored in SQLite as the one active standing intent. `nonNegotiables` is a structured list of hard requirements (e.g. `["attached bathroom", "no smoking"]`) matched against listing descriptions — it works with or without an LLM configured.
2. **Start the monitor** — `POST /api/monitor/start`. Every `MONITOR_INTERVAL_MIN` minutes (default 30) it: loads the active brief → gathers listings (the same `gatherListings()` the on-demand search uses) → skips anything already seen → scores + scam-checks + computes commute (the same `lib/evaluate.js` path `/api/match` uses) → alerts on a match or scam flag.
3. **Dedup survives restarts** — every evaluated listing is fingerprinted (`md5(sourceUrl || title)`) and stored in SQLite `seen_listings`, so a listing seen last week is never re-alerted. Rows older than 30 days are cleaned up automatically at the start of each cycle.
4. **Alerts** (`lib/alerts.js`) — every alert is logged to the console and saved to SQLite (`GET /api/alerts`). If `ALERT_WEBHOOK_URL` is set, it also POSTs a JSON payload; if `ALERT_TELEGRAM_BOT_TOKEN` + `ALERT_TELEGRAM_CHAT_ID` are set, it also sends a Telegram message. A failing sink never crashes the monitor.
5. **Graceful degradation** — no LLM configured → the monitor still runs a full cycle using the deterministic pipeline + rule-based scoring. No active brief → the monitor stays stopped and `/api/monitor/status` says so.

```bash
# One-time setup
curl -X POST localhost:3000/api/brief -H 'content-type: application/json' -d '{
  "destination": {"name": "KLCC", "lat": 3.1579, "lng": 101.7116},
  "budget": 1200, "pax": 1, "transportMode": "transit",
  "nonNegotiables": ["attached bathroom", "metered electric"]
}'
curl -X POST localhost:3000/api/monitor/start
curl localhost:3000/api/monitor/status
curl localhost:3000/api/alerts
```

Set `MONITOR_AUTOSTART=1` in `.env` to auto-start the monitor on boot whenever an active brief already exists.

### The LLM layer (`lib/llm.js`)

`callLLM` (single-shot, JSON or plain text) and `callLLMWithTools` (the multi-step tool-calling agent loop, with an `onStep` hook used for SSE progress) both call an OpenAI-compatible chat completions endpoint. Every LLM-driven feature degrades gracefully with no key configured: intent parsing and listing matching fall back to regex/rule-based logic, and the agentic search falls back to the deterministic DuckDuckGo pipeline.

### ToS / robots-compliance notes

- **Mudah.my is deliberately not scraped or headless-rendered.** Its robots.txt states "It is expressly forbidden to use spiders or other automated methods to access mudah.my" in plain English (its machine-readable Disallow rules don't literally cover listing paths, but the explicit ToS language does) — `lib/scrapers/index.js` flags it `tosBlocksAutomation: true` and both tier-1 scraping and tier-3 rendering skip it; Mudah listings are only ever read via the generic DuckDuckGo → fetch → LLM-extract path.
- **Other major Malaysian sites frequently sit behind Cloudflare's bot-protection challenge** ("Just a moment...", `challenges.cloudflare.com`) — a plain fetch gets a challenge page, not the listing. This is exactly what the Site-logins cookie mechanism above is for: paste a cookie from an already-authenticated/challenge-passed browser session and Compass's fetches carry it.
- Before any tier-3 headless render, `lib/robots.js` checks the target host's `robots.txt` regardless of site (fails open if unreachable).

## Quick start

```bash
# 1. Install dependencies
npm install

# 2. (Optional) install the headless-render browser binary for tier-3 scraping
npx playwright install chromium

# 3. (Optional) Configure LLM + search
cp .env.example .env
# Edit .env with your LLM_ENDPOINT, LLM_API_KEY, LLM_MODEL

# 4. Run
npm start
# → http://localhost:3000

# Or on a custom port:
node server.js --port 8080
# or:
PORT=8080 npm start
```

## Configuration (`.env`)

| Variable | Required | Description |
|---|---|---|
| `LLM_ENDPOINT` | No | OpenAI-compatible chat completions URL |
| `LLM_API_KEY` | No | API key for the LLM. If absent, uses rule-based fallback |
| `LLM_MODEL` | No | Model name (e.g. `glm-4.5`, `gpt-4o-mini`) |
| `TAVILY_API_KEY` | No | Only needed if your LLM does NOT support tool/function calling. When the LLM supports tools, the agent searches the web itself via free DuckDuckGo |
| `SEARXNG_URL` | No | Point at a self-hosted [SearXNG](https://github.com/searxng/searxng) instance for a more reliable free search than scraping DuckDuckGo's HTML page. Tried after Tavily, before DuckDuckGo. Needs SearXNG's JSON output format enabled |
| `FLARESOLVERR_URL` | No | Point at a self-hosted [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr) instance — last-resort Cloudflare-challenge solver tried when even the (already stealth-patched) tier-3 headless render still comes back blocked |
| `PORT` | No | Server port (default 3000) |
| `OVERPASS_URL` | No | Override the default Overpass mirror used for OSM station/interchange queries |
| `OSRM_URL` | No | Override the default public OSRM instance used for walking/driving routes |
| `MONITOR_INTERVAL_MIN` | No | Proactive monitor cycle interval in minutes (default 30) |
| `MONITOR_AUTOSTART` | No | `1` to auto-start the monitor on boot if an active brief exists (default 0) |
| `ALERT_MATCH_THRESHOLD` | No | Minimum match score (0-100) that triggers an alert (default 60) |
| `ALERT_WEBHOOK_URL` | No | POST a JSON payload here for every alert |
| `ALERT_TELEGRAM_BOT_TOKEN` / `ALERT_TELEGRAM_CHAT_ID` | No | Send alerts to a Telegram chat via a bot |

**Without an LLM key**, the app still works end-to-end: rule-based intent parsing, keyword matching, dedicated-site scraping, and scam detection all work with no key. The LLM adds intelligent description reading and lets the agent drive its own web search.

**Without Playwright installed**, tier-3 headless rendering is simply unavailable — tiers 1-2 (dedicated scrapers + static fetch) keep working and the server still boots clean.

## API endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Liveness + LLM/DB status |
| GET | `/api/config` | Frontend config (model name, no key) |
| POST | `/api/geocode` | Place name → lat/lng (Nominatim) |
| POST | `/api/parse-intent` | Free-text → structured criteria |
| POST | `/api/match` | Full search: gather → match → commute → scam → rank. Streams live progress via SSE when `Accept: text/event-stream`; plain JSON otherwise. `destination` is optional — provide `destination {lat,lng}`, `destinations [{lat,lng}]` (2+ hard, independently-scored destinations), `area`, `line`, and/or `transportMode` |
| POST | `/api/commute` | Rail commute for one listing (single hard destination) |
| POST | `/api/scam-check` | Scam detection for one listing |
| POST | `/api/evaluate-listing` | Evaluate a listing against criteria |
| POST | `/api/paste-listing` | Paste-a-listing mode (URL or text) — URLs go through the same 3-tier `fetchListingDetail` |
| POST | `/api/interact` | Log a user interaction (view/save/reject) |
| GET | `/api/activity` | Recent agent activity (for the UI feed) |
| GET | `/api/credentials` | List known sites + whether a cookie is saved (never the cookie value) |
| POST | `/api/credentials` | Save a cookie string for a site (`{site, cookie}`) |
| DELETE | `/api/credentials/:site` | Clear a site's saved cookie |
| GET | `/api/history` | Recent searches + saved listings |
| GET | `/api/stats` | Aggregate stats |
| POST | `/api/brief` | Upsert the persistent renting brief |
| GET | `/api/brief` | Get the active brief |
| POST | `/api/monitor/start` | Start the proactive monitor loop |
| POST | `/api/monitor/stop` | Stop the proactive monitor loop |
| GET | `/api/monitor/status` | Monitor status (running, next run, last cycle) |
| POST | `/api/monitor/run-now` | Force one monitor cycle immediately (testing) |
| GET | `/api/alerts` | Recent alerts from the monitor |

## Tech stack

- **Backend**: Node.js + Express, SQLite (better-sqlite3)
- **Scraping**: cheerio (dedicated per-site static scrapers), Playwright via `playwright-extra` + `puppeteer-extra-plugin-stealth`, real installed Chrome preferred over Playwright's bundled Chromium when available (headless render fallback for JS-rendered/blocked pages, optional dependency), FlareSolverr (optional last-resort Cloudflare solver)
- **Frontend**: Vanilla JS + Tailwind CSS (CDN) + Leaflet maps
- **External APIs**: Overpass (OSM stations/interchanges), api.data.gov.my (official GTFS static rail feed), OSRM (walking/driving routes), Nominatim (geocoding + area lookup), DuckDuckGo/Tavily/SearXNG (web search)
- **LLM**: Any OpenAI-compatible API (optional)
- **PWA**: Installable to home screen, works offline (service worker)

## File structure

```
compass/
├── server.js               # Express server, API routes (match/SSE, commute, scam, brief, monitor, credentials)
├── lib/
│   ├── llm.js              # Shared LLM config + callLLM() + callLLMWithTools() (agent loop)
│   ├── search.js           # Agentic web search, 3-tier fetchListingDetail, gatherListings dispatcher
│   ├── evaluate.js         # ruleMatchScore, scamCheck, findNearbyStations, findConvenientPlaces, commute, recommendNearbyAreas
│   ├── gtfs.js             # Official GTFS static rail feed overlay (api.data.gov.my) for authoritative station→line data
│   ├── credentials.js      # Encrypted (AES-256-GCM) per-site cookie store (site_credentials table)
│   ├── render.js           # Playwright headless-render wrapper (tier-3 fallback, optional dep)
│   ├── robots.js           # robots.txt fetch + parse, gates tier-3 renders
│   ├── scrapers/
│   │   ├── index.js        # Scraper registry + detectBlocked() + siteKeyForUrl() + KNOWN_SITES
│   │   ├── _shared.js      # Shared Next.js __NEXT_DATA__ state walker (iProperty/PropertyGuru)
│   │   ├── iproperty.js    # iProperty.com.my scraper
│   │   ├── propertyguru.js # PropertyGuru.com.my scraper
│   │   ├── carousell.js    # Carousell scraper
│   │   ├── edgeprop.js     # EdgeProp.my scraper
│   │   └── roomgrabs.js    # RoomGrabs.com scraper
│   ├── brief.js            # Persistent renting brief CRUD
│   ├── monitor.js          # Proactive gather loop (schedule → gather → dedup → score → alert)
│   ├── alerts.js           # Alert sink: console + DB + optional webhook/Telegram
│   ├── logger.js           # Structured JSON-line logging + activity buffer + SSE pub-sub (onEntry)
│   └── preferences.js      # SQLite store (searches, interactions, briefs, seen_listings, alerts, cache)
├── public/
│   ├── index.html          # Tailwind-based responsive PWA shell (incl. live progress panel, Site logins modal)
│   ├── app.js               # Frontend: SSE streaming, search, map, results, site logins, activity log
│   ├── styles.css          # Custom styles (Leaflet dark mode, markers, chips, progress-step pop-in)
│   ├── manifest.webmanifest
│   ├── sw.js                # Service worker (offline shell)
│   ├── icons/                # PWA icons
│   └── test-fixtures/        # js-shell.html, static-listing.html — tier-3 JS-shell detection fixtures
├── data/
│   ├── listings.json        # Market price bands only — the `.listings` array is unused (was the seed-data fallback, removed)
│   ├── compass.db           # SQLite DB (auto-created)
│   └── .cred.key            # AES-256-GCM key for site_credentials (auto-generated, mode 0600)
├── logs/
│   └── compass.log          # Structured logs (auto-created)
├── tools/                   # Utility scripts (curate_stations.js, gen_icons.py)
├── .env.example
└── package.json
```

## Wrap into an APK

Compass is a PWA — install it to your phone's home screen from the browser. To package as a real `.apk`, use [PWABuilder](https://www.pwabuilder.com/) or [Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap) (Trusted Web Activity).

## License

MIT

---
name: compass
description: Drive Compass (rental-listing matcher for Klang Valley) from any coding agent.
  One-shot search with custom requirements + transit distance, or decomposed endpoints when
  the agent fetches listings with its own browser. Use when the user asks to find rooms/rentals,
  check a listing's commute, score a listing against requirements, or run a Compass search.
---

# Compass — agent skill

Compass finds rooms to rent in Malaysia (Klang Valley): it gathers listings, matches them
against free-text expectations (Manglish OK), computes rail commute times, and flags scams.
You (the coding agent) are the harness — you handle sessions, logins and bot walls with your
own browser tools when a site blocks plain HTTP. Compass handles the part that needs custom
logic in one shot: matching, scoring, distance, scam heuristics.

## 0. Start the stack (once)

```sh
docker compose up -d          # web :3000, python API :8000, searxng :8080
curl -s localhost:3000/api/health   # {"ok":...} → ready
```

No Docker? `npm install && npm start` is enough for the web API.

## 1. One-shot search (most uses)

```sh
curl -s -X POST localhost:3000/api/match -H 'content-type: application/json' -d '{
  "freeText": "master room below RM900, metered electric, no shared bathroom, near Kelana Jaya line",
  "budget": 900, "pax": 1, "area": "Petaling Jaya", "transportMode": "train"
}'
```

Returns `{ criteria, convenientPlaces, results[] }` — each result already scored
(`matchScore` 0–100 + `matchReasons`), commute-checked (`commute` + named target),
scam-checked (`scam`). For an SSE stream add `Accept: text/event-stream`; every pipeline step
arrives as an event (useful for showing progress to the user).

Required input: at least one of `destination {lat,lng}` / `area` / `line` / `transportMode`.
`freeText` is where the custom requirements go — put everything there, no need to force it
into structured fields.

## 2. When you fetch listings yourself (your browser beats bot walls)

If a listing site blocks Compass's plain HTTP fetch, fetch it with your own browser tools and
run it through Compass's decomposed endpoints — no scraping code needed on your side:

```sh
# 1) turn the user's free-text requirements into the structured criteria object
#    (do this once per conversation, reuse it):
curl -s -X POST localhost:3000/api/parse-intent -H 'content-type: application/json' \
  -d '{"text": "master room below RM900, metered electric, no shared bathroom"}'

# 2) you opened a listing URL in your own browser → hand the page text (or the URL)
#    to Compass for extraction + scoring + scam-check + commute in one call:
curl -s -X POST localhost:3000/api/paste-listing -H 'content-type: application/json' \
  -d '{"text": "<page text or the listing URL>",
       "criteria": {<criteria from parse-intent>},
       "destination": {"lat": 3.1, "lng": 101.6}}'
# → { listing, match, scam, commute }

# decomposed variants when you already have the structured listing:
curl -s -X POST localhost:3000/api/evaluate-listing -H 'content-type: application/json' \
  -d '{"listing": {<listing fields>}, "criteria": {<criteria>}}'      # match score + reasons
curl -s -X POST localhost:3000/api/commute -H 'content-type: application/json' \
  -d '{"fromLat": 3.1, "fromLng": 101.6, "toLat": 3.15, "toLng": 101.62}'  # rail commute
curl -s -X POST localhost:3000/api/scam-check -H 'content-type: application/json' \
  -d '{"listing": {<listing fields>}}'
```

If a site needs a session cookie, save it once via `POST /api/credentials {site, cookie,
userAgent}` — subsequent Compass fetches to that site reuse it (stored encrypted, never
logged).

## 3. Ground rules

- **Personal use only.** Respect each listing site's terms; site-specific scrapers are OFF
  by default (`COMPASS_SITE_SCRAPERS=on` enables them). Do not use Compass as a paid service.
- No listing is fabricated: every result has a real `sourceUrl`. Thin results are reported
  thin — re-run with different queries rather than padding.
- Bus is excluded from transit commute (MRT/BRT/LRT/Monorail/KTM only).
- Don't store listings you fetched; Compass is gather-on-demand — re-run instead of caching.

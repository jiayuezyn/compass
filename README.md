# Compass 🧭

**Tell it what room you want, in your own words. It finds real listings in the Klang Valley, with train commute times and scam flags.**

![results](docs/screenshots/compass-results.png)

## Why

Looking for a room in KL means ten tabs, the same listing posted five times, photos that don't match, and "very near MRT" that turns out to be a 25-minute walk. The listing sites let you filter by price and area. None of them understand "own bathroom, metered electric, can walk to LRT, below RM900 lah". None tell you how long the train ride to work actually is. And the scams look exactly like the real ones.

I wanted one place where I type what I want the way I'd say it to a friend, and get back real listings, each with a price, a link, how long the commute is by rail, and a warning if something smells off. Building it was also a good excuse to make an AI agent that does real work on the open web: search, read, check, and show every step as it goes.

## What

- **Understands plain requests**, Manglish included: "dont want shared bathroom lah, want metered electric la".
- **Searches the web live.** An AI agent runs the searches, reads each listing page and pulls out price, location and room type. Every step shows up in a live panel while it works.
- **Real listings only.** Pages that list fifty rooms, or have no price, are dropped.
- **Rail commute times** (MRT, LRT, BRT, Monorail, KTM; no buses) from OpenStreetMap, to your office or to the nearest major interchange if you don't give one.
- **Scam flags**: below-market rent, booking-fee requests, "owner is overseas", pressure to pay fast.
- **One map** with commute labels on every room.
- **Watches for you.** Save a brief and it checks on a schedule, alerting only on new matches (webhook or Telegram).
- **Other agents can drive it.** It's a plain HTTP API, so Claude Code, Codex, Cursor or pi can call it. See [docs/AGENT_DRIVEN.md](docs/AGENT_DRIVEN.md).

Site-specific scrapers for the big listing portals exist but are **off by default** (`COMPASS_SITE_SCRAPERS=on`), because those sites' terms may not allow automated access. That's a deliberate choice: the general web search is the default, and it works. Mudah is never scraped.

## How to use

**1. Run it:**

```sh
cp .env.example .env                                  # add an LLM key (see below); works keyless too, just thinner
cp searxng/settings.example.yml searxng/settings.yml  # only for docker compose
docker compose up                                     # web :3000 + API :8000 + search :8080
# or without Docker:
npm install && npm start
```

**2. Open http://localhost:3000** and type what you want, or call it from the shell:

```sh
curl -s -X POST localhost:3000/api/match -H 'content-type: application/json' \
  -d '{"freeText": "master room below RM900, metered electric", "area": "Petaling Jaya"}'
```

**3. Add an AI key.** Click **AI key** in the top bar and paste a free key:

- **Gemini**: get one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). The most generous free tier. Google may use free-tier prompts to improve its models.
- **Groq**: get one at [console.groq.com/keys](https://console.groq.com/keys). Very fast, tighter per-minute limits.

The key stays in your browser and goes only with your own searches. The server never saves or logs it. Only these two providers are accepted from the browser, so nobody can point your server somewhere else.

Running it just for yourself? You can instead set `LLM_ENDPOINT`, `LLM_API_KEY` and `LLM_MODEL` in `.env` (any OpenAI-compatible endpoint with tool calling). A visitor's own key always wins over the server's. With no key at all, Compass falls back to rule-based matching and a simpler search.

**Deploy:** a `render.yaml` is included (Render → New → Blueprint → this repo). It needs the 2 GB Starter plan because of the headless browser. For a shared link, leave `LLM_API_KEY` empty so each visitor brings their own key and your quota is safe.

Architecture, all settings, API endpoints and file layout: [docs/REFERENCE.md](docs/REFERENCE.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Compass is a PWA, so you can add it to your phone's home screen.

## License

MIT

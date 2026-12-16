# Agent-driven Compass

Compass is built to be **driven by any coding agent**. The division of labour:

- **The agent's harness** does what harnesses are already good at: running a real browser,
  logging in, passing bot walls, waiting for JS pages. No bypassing code lives here.
- **Compass** does what needs custom logic in one shot: turning messy free-text requirements
  into structured criteria, matching listings against them, computing rail commute distance,
  and running scam heuristics. It is stateless about listings — gather, score, return.

This is why Compass doesn't try to be a scraping framework. Where a site blocks plain HTTP,
the agent fetches the page itself and hands the text to Compass's endpoints (below). Where
plain HTTP works, Compass's own gather path handles everything — no agent needed at all.

## Two ways to use it

### 1. One-shot (no agent involvement needed)

`POST /api/match` with `freeText` + an anchor (`area`, `line`, `destination`, or just
`transportMode`). Compass gathers via generic web search, scores, computes commute, flags
scams, returns ranked results. Site-specific scrapers are off by default; the generic path
needs no key and no browser.

### 2. Agent-in-the-loop (your agent's browser does the fetching)

```
agent browser → listing page text ─┐
user free-text requirements ───────┤
                                   ▼
                POST /api/parse-intent  → criteria
                POST /api/paste-listing {text, criteria, destination}
                                   │     → { listing, match, scam, commute }
                                   ▼
        agent shows the user: score, reasons, commute minutes, scam flags
```

The agent never writes a scraper and never stores listings — `paste-listing` does extract +
evaluate + scam + commute in one call, and the decomposed endpoints
(`/api/evaluate-listing`, `/api/commute`, `/api/scam-check`) are there when it already has
structured fields.

## Install the skill

`agent-skill/compass/SKILL.md` teaches any coding agent (Claude Code, Codex, Cursor, Aider,
pi — anything that can run shell commands) the endpoints and ground rules:

```sh
cp -R agent-skill/compass ~/.claude/skills/   # Claude Code
# other agents: paste the SKILL.md into the agent's rules/system prompt
```

## Why not "just use the agent for everything"?

Because the hard part of rental search isn't fetching pages — it's the custom requirements
("metered electric la, no shared bathroom, got lift or not") evaluated consistently, transit
distance computed against the right rail stations, and scam patterns checked the same way
every time. An LLM improvising those per-request gives different answers to the same room.
Compass makes them deterministic and comparable; the agent makes the fetching robust.

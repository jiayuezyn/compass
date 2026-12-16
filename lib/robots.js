/**
 * lib/robots.js — lightweight robots.txt check gating tier-3 headless renders.
 *
 * A Playwright render loads the full page (JS, images, XHR, etc.) — a much
 * heavier footprint on the target site than a single static fetch — so before
 * rendering, check the host's robots.txt for a Disallow that covers the path.
 * This is a courtesy pre-render check (longest-match Allow/Disallow, no
 * wildcard/regex robots extensions), not a full RFC 9309 implementation.
 * Fails open: unreachable/missing robots.txt or a parse error never blocks a
 * render — that mirrors how every browser/curl treats a missing robots.txt.
 */
const logger = require('./logger');

const UA_TOKEN = 'compass'; // matches "Compass/1.0" — see rawFetchHtml's User-Agent
const CACHE_TTL_MS = 60 * 60 * 1000;
const cache = new Map(); // host -> { rules, fetchedAt }

function parseRobots(text) {
  const groups = []; // [{ agents: string[], disallow: string[], allow: string[] }]
  let current = null;
  for (let rawLine of text.split('\n')) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'user-agent') {
      // A new User-agent line right after another one continues the same group;
      // once Allow/Disallow have been seen, a new User-agent starts a fresh group.
      if (current && !current.disallow.length && !current.allow.length) {
        current.agents.push(value.toLowerCase());
      } else {
        current = { agents: [value.toLowerCase()], disallow: [], allow: [] };
        groups.push(current);
      }
    } else if (key === 'disallow' && current) {
      current.disallow.push(value);
    } else if (key === 'allow' && current) {
      current.allow.push(value);
    }
  }
  return groups;
}

async function fetchRobots(host) {
  const now = Date.now();
  const cached = cache.get(host);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached.rules;
  let rules = [];
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`https://${host}/robots.txt`, { signal: controller.signal });
    clearTimeout(t);
    if (res.ok) rules = parseRobots(await res.text());
  } catch {
    // no robots.txt, unreachable, or timed out — fail open (empty ruleset = allow all)
  }
  cache.set(host, { rules, fetchedAt: now });
  return rules;
}

function isPathAllowed(rules, urlPath) {
  const forUs = rules.filter(g => g.agents.includes(UA_TOKEN));
  const wildcard = rules.filter(g => g.agents.includes('*'));
  const groups = forUs.length ? forUs : wildcard;
  if (!groups.length) return true;

  // Longest matching rule wins (standard robots.txt precedence); ties favor Allow.
  let best = { allow: true, len: -1 };
  for (const g of groups) {
    for (const rule of g.disallow) {
      if (rule === '') continue; // empty Disallow = allow everything
      if (urlPath.startsWith(rule) && rule.length >= best.len) best = { allow: false, len: rule.length };
    }
    for (const rule of g.allow) {
      if (rule && urlPath.startsWith(rule) && rule.length >= best.len) best = { allow: true, len: rule.length };
    }
  }
  return best.allow;
}

/** Returns true if robots.txt permits rendering this URL, false if disallowed. Fails open. */
async function isRenderAllowed(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  try {
    const rules = await fetchRobots(u.hostname);
    const allowed = isPathAllowed(rules, u.pathname || '/');
    if (!allowed) logger.warn('search', `robots.txt disallows ${u.pathname} on ${u.hostname} — skipping headless render`);
    return allowed;
  } catch {
    return true;
  }
}

module.exports = { isRenderAllowed };

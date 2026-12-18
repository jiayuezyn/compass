/**
 * lib/search.js — Compass search engine: the agent's information-gathering brain.
 *
 * When the LLM supports tool-calling (function calling), the agent drives the entire
 * gathering process itself: it decides what to search, fetches pages, reads them,
 * and returns structured listings. No external search API key needed — the LLM uses
 * our free DuckDuckGo + fetchPage tools under the hood.
 *
 * If the LLM doesn't support tools (or isn't configured), falls back to the
 * deterministic pipeline: DuckDuckGo → fetch → LLM extract.
 *
 * The agent does NOT store listings. It gathers them on-demand, reads each one with the
 * LLM, and returns structured data. A short-lived cache (30 min) prevents re-fetching.
 */

const logger = require('./logger');
// Gather floor: a search that returns 3 listings is not a search, it's a sample. The
// pipeline tops up (alternate queries/areas) until this is met or sources run dry —
// and reports honestly when they do.
const MIN_LISTINGS = 20;
const { LLM_API_KEY, callLLM, callLLMWithTools, safeParseJSON } = require('./llm');
const scrapers = require('./scrapers');
const { KNOWN_SITES } = scrapers;
const credentials = require('./credentials');
const prefs = require('./preferences');
const render = require('./render');
const robots = require('./robots');
const browse = require('./browse');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- DuckDuckGo HTML search (no API key required) ----------
async function duckDuckGoSearch(query, maxResults = 15) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: controller.signal
    });
    clearTimeout(t);
    if (!res.ok) {
      // DDG anomaly wall: HTTP 202 with a challenge page — treat as a hard block
      // (mark the backend down via the null return) and try the lite endpoint once
      const lite = await ddgLiteSearch(query, maxResults);
      if (lite && lite.length) return lite;
      return null;
    }
    const html = await res.text();
    const links = [];
    const re = /href="(https?:\/\/[^"]*uddg=([^&"]+)[^"]*)"/g;
    let m;
    while ((m = re.exec(html)) !== null && links.length < maxResults) {
      const decoded = decodeURIComponent(m[2]);
      links.push(decoded);
    }
    if (links.length === 0) {
      const re2 = /class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g;
      while ((m = re2.exec(html)) !== null && links.length < maxResults) {
        const href = m[1];
        const uddg = href.match(/uddg=([^&]+)/);
        if (uddg) links.push(decodeURIComponent(uddg[1]));
        else if (href.startsWith('http')) links.push(href);
      }
    }
    const results = [];
    const snippetRe = /class="result__snippet"[^>]*>(.*?)<\/[at]/gs;
    const snippets = [];
    let sm;
    while ((sm = snippetRe.exec(html)) !== null) {
      snippets.push(sm[1].replace(/<[^>]+>/g, '').trim());
    }
    for (let i = 0; i < links.length; i++) {
      results.push({ url: links[i], snippet: snippets[i] || '' });
    }
    return results;
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `DuckDuckGo search failed: ${e.message}`);
    const lite = await ddgLiteSearch(query, maxResults).catch(() => null);
    return lite && lite.length ? lite : null;
  }
}

// lite.duckduckgo.com — the plain-text endpoint; separate hostname, so when the html
// endpoint serves an anomaly wall this one often still answers (and vice versa).
async function ddgLiteSearch(query, maxResults = 15) {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', 'Accept': 'text/html' },
      signal: controller.signal
    });
    clearTimeout(t);
    if (!res.ok) return null;
    const html = await res.text();
    const links = [];
    const re = /href="(https?:\/\/[^"']*uddg=([^&"']+)[^"]*)"/g;
    let m;
    while ((m = re.exec(html)) !== null && links.length < maxResults) links.push(decodeURIComponent(m[2]));
    if (!links.length) {
      const re2 = /<a[^>]+href="(https?:[^"']+class="result-link"[^>]*>[^<]+)/g; // lite table rows: fallback raw anchors
      const re3 = /<a[^>]+href="(https?:\/\/(?!lite\.duckduckgo)[^"]+)"[^>]*>/g;
      while ((m = re3.exec(html)) !== null && links.length < maxResults) links.push(m[1]);
    }
    const snippetRe = /<td[^>]*class="result-snippet"[^>]*>(.*?)<\/td>/gs;
    const snippets = [];
    let sm;
    while ((sm = snippetRe.exec(html)) !== null) snippets.push(sm[1].replace(/<[^>]+>/g, '').trim());
    return links.map((u, i) => ({ url: u, snippet: snippets[i] || '' }));
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `DDG lite search failed: ${e.message}`);
    return null;
  }
}

// ---------- Tavily search (optional, if API key provided) ----------
async function tavilySearch(query, maxResults = 10) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query, max_results: maxResults, search_depth: 'advanced',
        include_answer: false, api_key: key
      }),
      signal: controller.signal
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`Tavily ${res.status}`);
    const data = await res.json();
    return (data.results || []).map(r => ({ url: r.url, snippet: r.content || '' }));
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `Tavily search failed: ${e.message}`);
    return null;
  }
}

// ---------- Jina Reader (r.jina.ai) — keyless proxy render → markdown ----------
// A third-party reader that fetches + renders a page and returns clean markdown.
// Gets past Cloudflare bot walls (propertyguru, speedhome, carousell…) with a plain
// HTTP call — no headless browser. Keyless works but is rate-limited (~20 RPM);
// set JINA_API_KEY for more. Returns null on any miss; caller falls through.
async function jinaReaderFetch(url) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 20000);
  try {
    const headers = { 'Accept': 'text/plain' };
    if (process.env.JINA_API_KEY) headers['Authorization'] = `Bearer ${process.env.JINA_API_KEY}`;
    const res = await fetch(`https://r.jina.ai/${url}`, { headers, signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`Jina ${res.status}`);
    const text = (await res.text()).trim();
    // Jina proxies the page, so a challenge page can still come through — treat
    // challenge text or anything too thin to be a real listing page as a miss.
    if (text.length < 500) return null;
    if (/just a moment|checking your browser|verify you are human|access denied/i.test(text.slice(0, 2000))) return null;
    return text;
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `Jina Reader failed: ${e.message}`);
    return null;
  }
}

// ---------- SearXNG search (optional, self-hosted metasearch — set SEARXNG_URL) ----------
// Self-hosting a SearXNG instance (https://github.com/searxng/searxng) fans a query out
// to dozens of upstream engines at once and returns clean JSON — a more reliable choice
// than scraping DuckDuckGo's HTML result page, which is the free default but gets its
// markup changed/blocked more often. Purely optional: unset SEARXNG_URL and this is a
// no-op, same fallback shape as tavilySearch above.
async function searxngSearch(query, maxResults = 15) {
  const base = process.env.SEARXNG_URL;
  if (!base) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const url = `${base.replace(/\/$/, '')}/search?q=${encodeURIComponent(query)}&format=json`;
    const res = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`SearXNG ${res.status}`);
    const data = await res.json();
    return (data.results || []).slice(0, maxResults).map(r => ({ url: r.url, snippet: r.content || '' }));
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `SearXNG search failed: ${e.message}`);
    return null;
  }
}

// ---------- unified web search: Tavily (keyed) → SearXNG (self-hosted, if configured) →
// DuckDuckGo HTML (free, no key/setup, but the one most likely to get blocked) ----------
// Both the agent's own web_search tool and the deterministic pipeline fallback go
// through this single function so a SEARXNG_URL (or TAVILY_API_KEY) upgrade benefits
// every gathering path at once instead of needing to be wired in twice.
//
// Backends fail independently (SearXNG down, DDG bot-wall 202). Keep a short in-memory
// cooldown per backend so one dead backend doesn't cost every search a 15s timeout —
// and so adding backend #4 (Brave, browser-use, harness fetch…) is one line here.
const BACKEND_COOLDOWN_MS = 60000;
const backendDownUntil = {}; // name → ts
function backendOk(name) { return (backendDownUntil[name] || 0) < Date.now(); }
function markBackendDown(name, ms = BACKEND_COOLDOWN_MS) { backendDownUntil[name] = Date.now() + ms; }

async function webSearch(query, maxResults = 15) {
  if (process.env.TAVILY_API_KEY && backendOk('tavily')) {
    const tav = await tavilySearch(query, maxResults);
    if (tav && tav.length) return tav;
    if (tav == null) markBackendDown('tavily');
  }
  if (process.env.SEARXNG_URL && backendOk('searxng')) {
    const sx = await searxngSearch(query, maxResults);
    if (sx && sx.length) return sx;
    if (sx == null) markBackendDown('searxng');
  }
  if (backendOk('ddg')) {
    const ddg = await duckDuckGoSearch(query, maxResults);
    if (ddg && ddg.length) return ddg;
    if (ddg == null) markBackendDown('ddg'); // bot-walled — cool down, don't hammer
  }
  if (backendOk('bing')) {
    const b = await bingSearch(query, maxResults);
    if (b && b.length) return b;
    if (b == null) markBackendDown('bing');
  }
  return [];
}

// Bing HTML (keyless). Wall-friendlier than DDG; same result shape.
async function bingSearch(query, maxResults = 15) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}&mkt=en-MY`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', 'Accept': 'text/html', 'Accept-Language': 'en-MY,en;q=0.9' },
      signal: controller.signal
    });
    clearTimeout(t);
    if (!res.ok) { logger.warn('search', `Bing ${res.status}`); return null; }
    const html = await res.text();
    const results = [];
    // bing wraps h2 anchors with attributes and hrefs are bing.com/ck/a redirects
    // carrying the real target as base64url in the u=a1… param — unwrap it
    const unwrapBingRedirect = (u) => {
      if (!/bing\.com\/ck\/a/.test(u)) return u;
      const mm = u.match(/u=a1([^&"]+)/); // hrefs are HTML-escaped: “&amp;u=a1…”
      if (!mm) return u;
      try { return decodeURIComponent(Buffer.from(decodeURIComponent(mm[1]).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return u; }
    };
    const re = /<h2><a [^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<h2>|$)/g;
    let m;
    while ((m = re.exec(html)) !== null && results.length < maxResults) {
      const url = unwrapBingRedirect(m[1]);
      if (!/^https?:\/\//.test(url) || /bing\.com\/ck\/a/.test(url)) continue; // unwrap failed → skip
      results.push({
        url,
        snippet: (m[3] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
      });
    }
    return results;
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `Bing search failed: ${e.message}`);
    return null;
  }
}

// ---------- low-level HTML fetch (shared by fetchPageText + fetchListingPage) ----------
async function rawFetchHtml(url, extraHeaders = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
        ...extraHeaders
      },
      signal: controller.signal,
      redirect: 'follow'
    });
    clearTimeout(t);
    const html = await res.text();
    return { html, status: res.status, ok: res.ok };
  } finally {
    clearTimeout(t);
  }
}

// ---------- fetch a listing page and extract text (generic, no site awareness) ----------
async function fetchPageText(url) {
  try {
    const { html, ok, status } = await rawFetchHtml(url);
    if (!ok) throw new Error(`fetch ${status}`);
    return extractTextFromHtml(html);
  } catch (e) {
    logger.warn('search', `Page fetch failed for ${url}: ${e.message}`);
    return null;
  }
}

// Strip undefined-valued keys (scrapers set some fields to `undefined` when a
// pattern almost-but-doesn't-quite match) so a merge doesn't clobber good data.
function stripUndefinedFields(o) {
  const r = {};
  for (const [k, v] of Object.entries(o || {})) if (v !== undefined) r[k] = v;
  return r;
}

// A title-only "listing" (no price, no description) is weak/likely-wrong signal —
// seen live: a per-site scraper's `$('h1').first()` fallback picking up an AD
// WIDGET's heading on the page (RoomGrabs listing extracted as title "Aliexpress",
// nothing else) and PropertyGuru's own category-page JSON-LD getting mistaken for a
// single listing ("26 Houses for Rent at Menara Bintang Goldhill", RM4499, no
// description/pax — an aggregate page, not a room). Two checks: (1) title alone
// without price OR description backing it up isn't enough to trust: (2) an explicit
// "N houses/rooms for rent" aggregate-page title pattern is rejected outright even
// when price/description ARE present, since a category page's own SEO title/price can
// both slip through check (1) together.
// Anchored — for title/og:title-style fields, which usually ARE exactly this phrase.
// Two shapes seen in the wild: "26 Houses for Rent at Menara..." (count+noun directly
// followed by for-rent/for-sale/found/available) and "2 Results - Houses for Rent in
// Bukit Bintang" (count+"Results" as its own clause, e.g. PropertyGuru's own <h1> on a
// search page, with the rest of the aggregate title after a separator) — the second
// shape doesn't have "for rent" immediately after the noun, so it needs its own branch.
const CATEGORY_PAGE_TITLE_RE = /^[\d,]+\+?\s*(houses?|rooms?|properties|units?|listings?|results?)\s+(for\s+rent|for\s+sale|found|available)|^[\d,]+\+?\s*results?\b/i;
// Unanchored — for free-text search snippets, where the same phrase sits mid-sentence
// ("Find 189 Room For Rent in Petaling Jaya on PropertyGuru...").
const CATEGORY_PAGE_PHRASE_RE = /[\d,]+\+?\s*(houses?|rooms?|rentals?|apartments?|condos?|flats?|properties|units?|listings?|results?)\s+(for\s+rent|for\s+sale|found|available)|\b[\d,]+\+?\s*results?\b/i;
// Site search/category pages whose wording dodges the two patterns above:
//   "31 unit(s) OF Apartments for Rent…" (count then "of X for rent")
//   "Search 1,674 houses and other properties for Rent…", "Find a room for rent…"
//   "View 32 Apartments for Rent in…"
const AGGREGATE_COUNT_OF_RE = /^\d[\d,.]*\s*(unit|room|house|apartment|condo|flat|property|listing|result)/i;
const AGGREGATE_VERB_RE = /^(search|find|view|browse|explore|show(ing)?|list(ing)?\s+of|look(ing)?\s+to|featured|filters?)\b/i;
const AGGREGATE_RENTALS_RE = /^(rooms?|houses?|apartments?|units?|properties|rentals?)\s+(rentals?|for\s+rent|for\s+sale)/i;
// Snippets that start with a date ("7 Jul 2025 ... M1 Co Living Room For Rent") — that's
// search-engine metadata, not a listing title. Table fragments (facebook "Room Price:- •
// Master Room - Rented Out • …") are page chrome, not titles either.
const SNIPPET_DATE_RE = /^\d{1,2}\s+\w{3,9}\s+\d{4}\b|^\w{3,9}\s+\d{1,2},?\s+\d{4}\b|^\d+\s+(days?|hours?|weeks?|months?|minutes?|min)\s+ago\b/i;
const SNIPPET_CHROME_RE = /^(room\s*price|price\s*[:=-]|\u2022|\d+\s*\u2022)/i;

function looksLikeRealListing(listing) {
  if (!listing) return false;
  if (listing.title) {
    if (CATEGORY_PAGE_TITLE_RE.test(listing.title)) return false;
    if (AGGREGATE_COUNT_OF_RE.test(listing.title)) return false;
    if (AGGREGATE_VERB_RE.test(listing.title)) return false;
    if (AGGREGATE_RENTALS_RE.test(listing.title)) return false;
    if (listing.fromSnippetOnly && (SNIPPET_DATE_RE.test(listing.title) || SNIPPET_CHROME_RE.test(listing.title))) return false;
  }
  return !!(listing.price || listing.description);
}

/**
 * Merge a dedicated per-site scraper's structured fields with the LLM's
 * extraction of the same page. Scraped fields win (higher fidelity, pulled
 * straight from the site's own structured data/DOM) — the LLM fills whatever
 * the scraper didn't find, and if the LLM found nothing at all (not configured,
 * timed out, or judged the page not a listing) a scraper-only result is still
 * usable as long as it has real signal — see looksLikeRealListing, which this
 * always runs the final merged result through before returning it as usable.
 */
function mergeStructured(llmResult, structured) {
  const clean = stripUndefinedFields(structured);
  const merged = !Object.keys(clean).length ? llmResult : (llmResult ? { ...llmResult, ...clean } : clean);
  return looksLikeRealListing(merged) ? merged : null;
}

/**
 * Fetch a listing page with site-awareness: attaches any saved cookie for the
 * site, detects bot-protection/login walls, and runs the dedicated scraper for
 * known sites (iProperty/PropertyGuru/Carousell/EdgeProp). Unknown sites just
 * get the generic cleaned text, same as fetchPageText.
 */
async function fetchListingPage(url) {
  const siteKey = scrapers.siteKeyForUrl(url);
  const stored = siteKey ? credentials.getCookie(siteKey) : null;
  const extraHeaders = {};
  if (stored?.cookie) extraHeaders.Cookie = stored.cookie;
  // cf_clearance (and similar challenge cookies) are bound to the UA that solved the
  // challenge — sending our default UA gets the cookie silently rejected by Cloudflare.
  // Use the browser UA saved alongside the cookie so the fetch matches.
  if (stored?.ua) extraHeaders['User-Agent'] = stored.ua;

  let html, status;
  try {
    const r = await rawFetchHtml(url, extraHeaders);
    html = r.html;
    status = r.status;
  } catch (e) {
    logger.warn('search', `Page fetch failed for ${url}: ${e.message}`);
    return { url, text: null, structured: null, blocked: null };
  }

  const blockInfo = scrapers.detectBlocked(html, status);
  if (blockInfo) {
    const site = siteKey || (() => { try { return new URL(url).hostname; } catch { return url; } })();
    if (!KNOWN_SITES.some(s => s.key === site)) {
      // Blocked on a site we don't already recognize — auto-register it so it
      // shows up in Site logins for the user to add cookies (owner instruction:
      // "if the agent finds new blocked sites, just go add them to Site logins").
      prefs.recordDiscoveredSite(site, site, blockInfo.reason);
    }
    if (stored?.cookie) {
      // We sent a stored cookie (and its matching UA) and still got walled — the
      // cookie itself (not just the missing-UA case) is the problem: expired.
      // Persist that (not just surface it for this one request) so Site logins
      // can flag it before the next search even runs.
      credentials.markPossiblyExpired(site);
      logger.warn('search', `${site} cookie expired — still blocked (${blockInfo.kind}): ${blockInfo.reason} — ${url.slice(0, 70)}`);
      return {
        url, text: null, structured: null,
        blocked: { site, kind: 'expired', reason: `${site} cookie expired — re-visit ${site} in your browser, re-add cookie + UA in Site logins.` },
        html: null
      };
    }
    logger.warn('search', `${site} blocked fetch (${blockInfo.kind}): ${blockInfo.reason} — ${url.slice(0, 70)}`);
    return { url, text: null, structured: null, blocked: { site, ...blockInfo }, html: null };
  }
  if (status < 200 || status >= 300) {
    logger.warn('search', `Page fetch failed for ${url}: HTTP ${status}`);
    return { url, text: null, structured: null, blocked: null, html: null };
  }
  // Got a normal page back using a stored cookie — it's still good. Clears any
  // possibly_expired flag a previous request might have set (self-heals once the
  // user pastes a fresh cookie, or if a prior block turns out to have been transient).
  if (siteKey && stored?.cookie) credentials.markVerified(siteKey);

  const text = extractTextFromHtml(html);
  let structured = null;
  const scraper = scrapers.findScraperForUrl(url);
  if (scraper) {
    try {
      structured = scraper.scrape(html, url);
      if (structured) {
        logger.info('search', `Scraped ${scraper.label}: ${structured.title || structured.area || 'listing'}${structured.price ? ` (RM${structured.price})` : ''}`);
      }
    } catch (e) {
      logger.warn('search', `${scraper.label} scraper failed on ${url.slice(0, 50)}: ${e.message}`);
    }
  }
  // `html` is kept (not just `text`) so fetchListingDetail can run JS-shell
  // detection on the raw markup without re-fetching the page.
  return { url, text, structured, blocked: null, html };
}

// ==============================================================
// TIER-3 ESCALATION — JS-shell detection + Playwright headless render
// ==============================================================
//
// looksLikeJsShell(html, text) threshold (tune here if real sites misfire):
//   1. SPA-root signal: a `<div id="root|app|__next|___gatsby">` mount point is
//      present in the static HTML AND the cleaned extracted text is under 400
//      chars AND no listing keyword appears anywhere in that text. This is the
//      textbook signature of a client-rendered app whose server HTML is just the
//      mount div — content only exists after JS runs.
//   2. Generic signal (catches SPA frameworks without a recognizable root id):
//      text-to-HTML ratio under 5% AND extracted text under 500 chars AND no
//      listing keyword. A normal listing page's cleaned text is usually
//      thousands of characters; a bare shell is near-zero.
// Both branches require "no listing keyword" so a real-but-terse listing page
// (a one-line ad) is never escalated — only genuinely empty shells are.
const SPA_ROOT_RE = /<div[^>]+id=["'](?:root|app|__next|___gatsby)["']/i;
const LISTING_KEYWORDS_RE = /\b(rm\s?\d|room|studio|condo|apartment|bedroom|sqft|sq\s?ft|bathroom|deposit|rental|whatsapp|contact)\b/i;

function looksLikeJsShell(html, text) {
  if (!html) return false; // nothing fetched at all — not our call to make here
  const textLen = (text || '').length;
  if (LISTING_KEYWORDS_RE.test(text || '')) return false; // real signal found — never escalate
  if (SPA_ROOT_RE.test(html) && textLen < 400) return true;
  const ratio = html.length ? textLen / html.length : 1;
  if (ratio < 0.05 && textLen < 500) return true;
  return false;
}

/**
 * fetchListingDetail(url) — the single tiered dispatcher for "any URL in":
 *   Tier 1 — dedicated cheerio scraper for a known site (folded into
 *            fetchListingPage above, which fetches once and applies the
 *            matching scraper). Fastest.
 *   Tier 2 — static fetch + extractTextFromHtml. Fast, works for most sites.
 *   Tier 3 — Playwright headless render, ONLY when tier 2's output
 *            looksLikeJsShell(). Slowest — last resort, and only engaged when
 *            Playwright is installed and robots.txt doesn't disallow it.
 * Rendered results are cached 30 min keyed by URL (reusing listing_cache) so a
 * repeat fetch of the same URL never re-renders.
 */
async function fetchListingDetail(url) {
  const staticPage = await fetchListingPage(url);

  let host;
  try { host = new URL(url).hostname; } catch { host = url; }

  // A Cloudflare-style bot challenge at the plain-fetch level ('bot' or 'expired' — a
  // stored cookie that itself just got rejected is the same underlying wall, not a
  // different problem; 'login' is excluded, since no amount of browser automation
  // gets past an actual login requirement without credentials) is worth one real
  // headless-browser attempt: some challenges are solvable by anything that actually
  // navigates and executes JS, even when replaying a stored cookie via plain fetch
  // just failed (Cloudflare clearance can be shorter-lived / more tightly bound than
  // just UA — real navigation gets a fresh shot rather than reusing a dead token).
  // Same ToS/robots.txt safety checks the JS-shell escalation below applies — e.g.
  // this never touches Mudah.my (tosBlocksAutomation: true in KNOWN_SITES).
  if (staticPage.blocked) {
    if (!['bot', 'expired'].includes(staticPage.blocked.kind)) return { ...staticPage, tier: null };
    if (scrapers.isTosBlockedForAutomation(url)) return { ...staticPage, tier: null, tosBlocked: true };
    if (!(await robots.isRenderAllowed(url))) return { ...staticPage, tier: null, robotsBlocked: true };

    // Cheapest unblock first: Jina Reader is one HTTP round-trip vs ~10s of
    // headless browser (and works even when Playwright isn't installed). Markdown
    // only — no structured JSON-LD — but the extraction step reads text anyway.
    // Same ToS/robots guards as the browser tiers above apply (e.g. still never
    // touches Mudah.my, whose ToS forbids automated access).
    const jinaText = await jinaReaderFetch(url);
    if (jinaText) {
      logger.info('search', `Jina Reader got past the block on ${host}: ${jinaText.length} chars`);
      return { url, text: jinaText, structured: null, blocked: null, tier: 3, unblocked: true, via: 'jina' };
    }

    if (!render.isAvailable()) return { ...staticPage, tier: null };
    logger.info('search', `${host} blocked at static-fetch level — attempting real headless browser render…`);
    const siteKeyForRender = scrapers.siteKeyForUrl(url);
    const storedForRender = siteKeyForRender ? credentials.getCookie(siteKeyForRender) : null;
    let renderedHtml = null;
    try {
      renderedHtml = await logger.timed('search', `headless-render-blocked ${host}`, () => render.renderPage(url, { userAgent: storedForRender?.ua || undefined }));
    } catch (e) {
      logger.warn('search', `Headless render threw for ${host}: ${e.message}`);
    }
    let finalHtml = renderedHtml;
    let stillBlocked = renderedHtml ? scrapers.detectBlocked(renderedHtml, 200) : null;

    // Our own stealth-Playwright render either failed outright or still got
    // fingerprinted — one last attempt via FlareSolverr (a separate Docker service
    // purpose-built for exactly this, undetected-chromedriver under the hood), if
    // configured. Slower (separate process/service round-trip) so it's only worth
    // trying after the cheaper in-process render has already had its shot.
    if ((!renderedHtml || stillBlocked) && render.flareSolverrAvailable()) {
      logger.info('search', `${host} ${renderedHtml ? 'still blocked after' : 'failed'} headless render — trying FlareSolverr…`);
      const flareResult = await logger.timed('search', `flaresolverr ${host}`, () =>
        render.renderViaFlareSolverr(url, { userAgent: storedForRender?.ua || undefined })
      );
      if (flareResult?.html) {
        const flareStillBlocked = scrapers.detectBlocked(flareResult.html, 200);
        if (!flareStillBlocked) {
          finalHtml = flareResult.html;
          stillBlocked = null;
          logger.info('search', `FlareSolverr got past the block on ${host}`);
        } else {
          logger.warn('search', `${host} still blocked even via FlareSolverr: ${flareStillBlocked.reason}`);
        }
      }
    }

    if (!finalHtml) return { ...staticPage, tier: null, renderFailed: true };
    if (stillBlocked) return { ...staticPage, tier: null, renderStillBlocked: true };

    const renderedText = extractTextFromHtml(finalHtml);
    let renderedStructured = null;
    const scraper = scrapers.findScraperForUrl(url);
    if (scraper) {
      try { renderedStructured = scraper.scrape(finalHtml, url); } catch { /* text-only fallback */ }
    }
    logger.info('search', `Headless browser got past the block on ${host}: extracted ${renderedText.length} chars${renderedStructured ? ' + scraped fields' : ''}`);
    return { url, text: renderedText, structured: renderedStructured, blocked: null, tier: 3, unblocked: true };
  }

  if (!staticPage.html) return { ...staticPage, tier: staticPage.text ? 2 : null };

  const tier1Matched = !!scrapers.findScraperForUrl(url);
  if (tier1Matched && staticPage.structured) return { ...staticPage, tier: 1 };

  if (!looksLikeJsShell(staticPage.html, staticPage.text)) return { ...staticPage, tier: 2 };

  const renderCacheKey = 'render_' + crypto.createHash('md5').update(url).digest('hex');
  const cached = prefs.getCache(renderCacheKey);
  if (cached) {
    logger.info('search', `Using cached headless render for ${host} (no re-render)`);
    return { url, text: cached.text, structured: cached.structured, blocked: null, tier: 3, cached: true };
  }

  if (!render.isAvailable()) {
    logger.warn('search', `${host} looks JS-rendered but Playwright isn't installed — using thin tier-2 text`);
    return { ...staticPage, tier: 2, jsShellUnrendered: true };
  }

  // Some sites' ToS forbids automated access in plain English even where their
  // robots.txt Disallow rules don't literally cover the path (e.g. Mudah.my) —
  // check that explicit list first, then the standard robots.txt rules.
  if (scrapers.isTosBlockedForAutomation(url)) {
    logger.warn('search', `${host}'s ToS prohibits automated access — skipping headless render, using tier-2 text`);
    return { ...staticPage, tier: 2, tosBlocked: true };
  }
  const allowed = await robots.isRenderAllowed(url);
  if (!allowed) {
    return { ...staticPage, tier: 2, robotsBlocked: true };
  }

  logger.info('search', `Rendering ${host} in headless browser…`);
  // Same UA-match reasoning as the static fetch above: if the site's cookie was
  // solved by a specific browser, the headless context should present as that
  // same browser too, or a fresh Cloudflare challenge will show up in the render.
  const siteKeyForRender = scrapers.siteKeyForUrl(url);
  const storedForRender = siteKeyForRender ? credentials.getCookie(siteKeyForRender) : null;
  let renderedHtml = null;
  try {
    renderedHtml = await logger.timed('search', `headless-render ${host}`, () => render.renderPage(url, { userAgent: storedForRender?.ua || undefined }));
  } catch (e) {
    logger.warn('search', `Headless render threw for ${host}: ${e.message}`);
  }
  if (!renderedHtml) return { ...staticPage, tier: 2, renderFailed: true };

  const renderedText = extractTextFromHtml(renderedHtml);
  let renderedStructured = null;
  const scraper = scrapers.findScraperForUrl(url);
  if (scraper) {
    try { renderedStructured = scraper.scrape(renderedHtml, url); } catch { /* fall through with text only */ }
  }
  logger.info('search', `Rendered ${host}: extracted ${renderedText.length} chars${renderedStructured ? ' + scraped fields' : ''}`);

  prefs.setCache(renderCacheKey, { text: renderedText, structured: renderedStructured }, 30);

  return { url, text: renderedText, structured: renderedStructured, blocked: null, tier: 3 };
}

function extractTextFromHtml(html) {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (text.length > 8000) text = text.slice(0, 8000) + '\n[truncated]';
  return text;
}

// ---------- LLM extraction prompt ----------
const EXTRACTION_SYS = `You are a rental listing extractor for the Malaysian market (Klang Valley).
Given raw text from a property listing page, extract a structured listing object.
Return ONLY a JSON object with these keys (omit if unknown):
{
  "title": string,
  "property": string (condo/building name),
  "area": string (neighborhood, e.g. "Mont Kiara", "Cheras"),
  "roomType": "master" | "middle" | "small" | "whole" | null,
  "price": number (monthly rent in MYR, digits only),
  "deposit": string (e.g. "2+1"),
  "lat": number,
  "lng": number,
  "pax": number (how many can stay),
  "availableFrom": string,
  "bathroom": "attached" | "shared" | null,
  "electric": "metered" | "flat_rate" | null,
  "furnished": boolean,
  "hasWindow": boolean,
  "ac": boolean,
  "wifi": boolean,
  "parking": boolean,
  "agentName": string,
  "contact": string (WhatsApp link, phone, or "wa.me/..."),
  "description": string (the full listing description, cleaned up, max 500 chars)
}
Rules:
- Prices are in Malaysian Ringgit (RM). Extract the monthly rent, not deposit amounts.
- "master room" = room with attached bathroom. "middle room" / "small room" are shared bathroom.
- "metered electric" or "sub meter" = "metered". "include utilities" or "flat rate" = "flat_rate".
- If the text is not a rental listing (e.g. search page, article, ad), return {"_skip": true}.
- Do NOT invent data. If a field isn't mentioned, omit it.`;

async function llmExtractListing(pageText, url, usageTracker = null) {
  if (!LLM_API_KEY) return null;
  try {
    const { content, usage } = await callLLM([
      { role: 'system', content: EXTRACTION_SYS },
      { role: 'user', content: `URL: ${url}\n\nRAW PAGE TEXT:\n"""${pageText}"""` }
    ], { json: true, timeoutMs: 30000 });
    if (usageTracker) usageTracker.add('extract', usage);
    if (!content) return null;
    const obj = safeParseJSON(content);
    if (!obj || obj._skip) return null;
    return obj;
  } catch (e) {
    logger.warn('search', `LLM extraction failed: ${e.message}`);
    return null;
  }
}

// ---------- build search query ----------
// `places` is the ranked convenient-places list from findConvenientPlaces (interchanges
// first) — the top 2-3 names drive the search instead of a hard destination name, so
// the query still targets somewhere useful even when the user gave no destination.
// `fallbackName` (destination.name, if a hard dest was given) is used only if OSM
// discovery returned nothing at all.
function buildSearchQuery(places, budget, pax, freeText, fallbackName, variant = 0) {
  // variants: 0 = room wording · 1 = whole-unit wording · 2 = listing-page wording
  // (the gather floor needs several phrasings — one query cannot reach 20 sources)
  const parts = [["room for rent"], ["whole unit for rent", "apartment for rent"], ["room rental"]][variant % 3];
  const names = (places || []).slice(0, 3).map(p => p.name).filter(Boolean);
  if (names.length > 1) parts.push(`near ${names.join(' OR ')}`);
  else if (names.length === 1) parts.push(`near ${names[0]}`);
  else if (fallbackName) parts.push(fallbackName);
  parts.push('Klang Valley Malaysia');
  if (budget) parts.push(`RM${budget}`);
  if (freeText) parts.push(freeText.split(/\s+/).slice(0, 10).join(' '));
  return parts.join(' ');
}

// ---------- cache key ----------
// Includes the convenient-place inputs (area/line/transportMode) alongside the
// original dest/budget/pax/freeText so different input shapes never share an entry —
// e.g. {line:'Kelana Jaya'} and {area:'Kelana Jaya'} must not collide.
function cacheKey(dest, budget, pax, freeText, area, line, transportMode) {
  const str = `${dest?.lat?.toFixed(3)},${dest?.lng?.toFixed(3)}:${budget || 0}:${pax || 0}:${(freeText || '').toLowerCase().trim()}:${(area || '').toLowerCase().trim()}:${(line || '').toLowerCase().trim()}:${transportMode || ''}`;
  return crypto.createHash('md5').update(str).digest('hex');
}

// ==============================================================
// STRUCTURED-CRITERIA SIMILARITY CACHE (Option A — no embeddings)
// ==============================================================
//
// A layer ON TOP of the exact 30-min listing_cache above (that one is
// untouched — same key, same 30-min TTL). This cache instead fuzzy-matches
// a NEW search's normalized criteria against past live gathers within
// CACHE_TTL_HOURS, so differently-phrased-but-equivalent searches ("room near
// KLCC under 800" vs "KLCC master room budget 800") reuse results instantly.
//
// Normalization rules:
//   - destination/area/line -> one "area bucket" string: an explicit area or
//     line name wins (already a structured place name); otherwise a lat/lng
//     destination is rounded to a ~1.1km grid cell (2 decimal places) so
//     near-identical coordinates bucket together without needing a reverse-
//     geocode network call on every search.
//   - budget -> matched by tolerance (±10%, or ±RM50 if that's larger, so
//     cheap budgets like RM400 still get a usable band) rather than a fixed
//     bucket label.
//   - pax, transportMode -> exact match.
//   - freeText -> lowercased, stopword-stripped keyword set; two sets match
//     if they overlap at all (either side having no free text is never
//     treated as a mismatch).
const CACHE_TTL_HOURS = Number(process.env.CACHE_TTL_HOURS) || 24;
const STALE_EXCLUDE_DAYS = 7; // a 'stale' (unconfirmed) listing older than this is dropped from a cache hit
const CACHE_MISS_STALE_RATIO = 0.5; // >50% of a candidate's listings dead/unconfirmed -> treat as a miss

function normalizeAreaBucket({ destination, area, line } = {}) {
  if (area) return `area:${area.toLowerCase().trim()}`;
  if (line) return `line:${line.toLowerCase().trim()}`;
  if (destination?.lat != null && destination?.lng != null) {
    return `geo:${destination.lat.toFixed(2)},${destination.lng.toFixed(2)}`;
  }
  if (destination?.name) return `name:${destination.name.toLowerCase().trim()}`;
  return 'none';
}

function budgetsMatch(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const tolerance = Math.max(Math.max(a, b) * 0.10, 50);
  return Math.abs(a - b) <= tolerance;
}

const KEYWORD_STOPWORDS = new Set([
  'a', 'an', 'the', 'near', 'under', 'below', 'above', 'with', 'without', 'for',
  'and', 'or', 'room', 'rooms', 'budget', 'rm', 'my', 'looking', 'want', 'need',
  'pls', 'please', 'around', 'about', 'within', 'in', 'at', 'to', 'of', 'is', 'lah'
]);

function keywordSet(freeText) {
  return new Set(
    (freeText || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
      .filter(w => w.length > 2 && !KEYWORD_STOPWORDS.has(w) && !/^\d+$/.test(w))
  );
}

function keywordsOverlap(setA, setB) {
  if (!setA.size || !setB.size) return true; // one side has no free text — don't penalize
  for (const w of setA) if (setB.has(w)) return true;
  return false;
}

/** Filter a cached listing set down to fresh/still-usable listings via listing_freshness. */
function filterFreshListings(listings) {
  const urls = listings.map(l => l.sourceUrl).filter(Boolean);
  const freshMap = prefs.getFreshnessMap(urls);
  let staleCount = 0, removedCount = 0;
  const now = Date.now();
  const usable = [];
  for (const l of listings) {
    const row = l.sourceUrl && freshMap.get(l.sourceUrl);
    if (!row) { usable.push(l); continue; } // never checked (e.g. just gathered) — assume fine
    if (row.status === 'removed') { removedCount++; continue; }
    if (row.status === 'stale') {
      const ageDays = (now - new Date((row.last_checked || '').replace(' ', 'T') + 'Z').getTime()) / 86400000;
      if (ageDays > STALE_EXCLUDE_DAYS) { staleCount++; continue; }
      usable.push({ ...l, freshnessStatus: 'stale' });
      continue;
    }
    usable.push({ ...l, freshnessStatus: 'fresh' });
  }
  return { usable, staleCount, removedCount };
}

/**
 * Fuzzy-match a new search's criteria against past live gathers (similarity_cache)
 * within `ttlHours`. Returns { listings, searchCacheId, ageMinutes, staleCount,
 * removedCount } on a hit, or null on a miss (no candidate close enough, or the
 * best candidate's listings are mostly dead — caller should re-gather).
 */
function findSimilarCachedSearch(criteria, { ttlHours } = {}) {
  const ttl = ttlHours || CACHE_TTL_HOURS;
  const cutoff = new Date(Date.now() - ttl * 3600000).toISOString().replace('T', ' ').replace(/\.\d+Z?$/, '');
  const areaBucket = normalizeAreaBucket(criteria);
  const kwSet = keywordSet(criteria.freeText);
  const wantMode = criteria.transportMode || 'transit';
  const wantPax = criteria.pax || null;

  const candidates = prefs.similarityCandidates(cutoff);
  for (const row of candidates) {
    if (row.area_bucket !== areaBucket) continue;
    if ((row.pax || null) !== wantPax) continue;
    if ((row.transport_mode || 'transit') !== wantMode) continue;
    if (!budgetsMatch(row.budget, criteria.budget)) continue;
    let rowKw;
    try { rowKw = new Set(JSON.parse(row.keywords || '[]')); } catch { rowKw = new Set(); }
    if (!keywordsOverlap(kwSet, rowKw)) continue;

    let listings;
    try { listings = JSON.parse(row.listings_json); } catch { continue; }
    if (!Array.isArray(listings) || !listings.length) continue;

    const { usable, staleCount, removedCount } = filterFreshListings(listings);
    const dropped = staleCount + removedCount;
    if (!usable.length || dropped / listings.length > CACHE_MISS_STALE_RATIO) {
      continue; // too many dead listings in this candidate — try an older/different one, or fall through to a miss
    }

    const createdMs = new Date((row.created_at || '').replace(' ', 'T') + 'Z').getTime();
    const ageMinutes = Math.max(0, Math.round((Date.now() - createdMs) / 60000));
    return { listings: usable, searchCacheId: row.id, ageMinutes, staleCount, removedCount };
  }
  return null;
}

// ==============================================================
// AGENTIC SEARCH — LLM drives the gathering with tool-calling
// ==============================================================
//
// The LLM gets 3 tools:
//   web_search(query)  — searches DuckDuckGo, returns URLs + snippets
//   fetch_page(url)     — fetches a page, returns cleaned text
//   done(listings)      — signals completion with extracted listings
//
// The LLM decides what to search, which pages to read, and extracts
// structured listing data — all in one agentic loop. No extra API key.

const AGENT_SYS = `You are Compass, a rental room search agent for the Klang Valley region of Malaysia.

Your job: search the web and fetch pages to find real room rental listings.

TOOLS — two speeds, pick per site:
- FAST (default): web_search(query) to find listing URLs, then fetch_page(url) to read them. Use this first — it's cheap and quick.
- INTERACTIVE BROWSE (only when the fast path isn't working — a site's own URL structure is blocked, or you keep landing on a generic category/search-results page instead of a real listing): browse_open(url) opens a real browser session and returns the page's text plus a NUMBERED LIST of clickable/typeable elements (you cannot see the page, only this list — refer to elements by index). browse_click(index) clicks one. browse_type(index, text, submit) types into a search box (submit=true presses Enter). browse_scroll() loads more on infinite-scroll pages. Use these to actually operate a site's own search box and click into a real listing, the way a human would, then call browse_read() once you've reached a page that looks like one specific room listing (not a list of many) — that saves it for extraction, same as fetch_page.

EFFICIENT STRATEGY (be fast — don't over-search):
1. Do 1-2 web_search calls to find listing URLs on Malaysian property sites (ibilik.com, mudah.my, propertyguru, roomz.asia, carousell, livn.my).
2. fetch_page on the 5-6 most promising URLs. Many sites block access (403/401) — skip failures immediately.
3. Only if that's not yielding real listings, try ONE browse_open session on a promising site instead — open→type a search term→submit→click into one real result→browse_read. Don't repeat this for many sites, it's slower.
4. When you're done, simply respond with a brief summary of what you found. The system will extract listings automatically from the pages you fetched/read.

CRITICAL RULES:
- Do NOT search more than 3 times. If you've searched 3 times, stop searching.
- Do NOT fetch more than 6 pages total (fetch_page + browse_read combined). If you've reached 6, stop.
- If a page returns 403/401/404, skip it — don't retry the same URL.
- Prioritize individual listing pages over search-result index pages. If browse_open/browse_click lands you on a page listing MANY rooms (a category page), that's not done yet — click into ONE specific listing before calling browse_read.
- When you're done, just write a short text summary. You don't need to output structured JSON.`;

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for room rental listings. Returns URLs and snippets. Use this to find listing pages on Malaysian property sites.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query, e.g. "master room for rent Mont Kiara Malaysia"' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_page',
      description: 'Fetch and read the content of a web page. Returns cleaned text (HTML stripped). Use this to read individual listing pages found via web_search.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The full URL to fetch' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_open',
      description: 'Open a real interactive browser session and navigate to a URL — use this INSTEAD of fetch_page when you need to actually search a site (type into its own search box) rather than just read a known URL. Returns a page text preview plus a NUMBERED LIST of clickable/typeable elements on the page (you cannot see the page visually — refer to elements by their index in browse_click/browse_type).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: "URL to open, e.g. a property site's homepage or search page" }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_click',
      description: 'Click an element on the currently open browse_open page by its index (from the elements list returned by browse_open/browse_click/browse_type/browse_scroll). Returns the updated page state after the click.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'The element index to click' }
        },
        required: ['index']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_type',
      description: 'Type text into an input/textarea element on the currently open browse_open page by its index. Set submit=true to press Enter afterward (e.g. to submit a search box). Returns the updated page state.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'The input element index to type into' },
          text: { type: 'string', description: 'Text to type, e.g. a search query or area name' },
          submit: { type: 'boolean', description: 'Press Enter after typing (default false)' }
        },
        required: ['index', 'text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_scroll',
      description: 'Scroll down on the currently open browse_open page — use this to load more results on an infinite-scroll listing page. Returns the updated page state (often reveals new elements as content loads).',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browse_read',
      description: 'Read the FULL content of the currently open browse_open page and save it for listing extraction. Call this once you have navigated (via browse_open/browse_click) to what looks like ONE actual room listing page — not a search-results/category page listing many rooms. This is the browse-session equivalent of fetch_page.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  }
];

/**
 * Extract listings from fetched pages sequentially (one at a time)
 * to avoid rate-limiting the LLM endpoint with concurrent requests.
 */
async function extractFromFetchedPages(pages, usageTracker = null) {
  if (!pages.length) return [];
  logger.info('search', `Extracting listings from ${pages.length} fetched pages (sequential)…`);

  // Filter to pages with meaningful content, and deduplicate by URL
  const seen = new Set();
  const candidatePages = pages.filter(p => {
    if (!p.text || p.text.length < 200) return false;
    if (seen.has(p.url)) return false;
    seen.add(p.url);
    return true;
  });
  if (!candidatePages.length) return [];

  const listings = [];
  for (const p of candidatePages) {
    if (listings.length >= 24) break; // raise the floor, not the ceiling — gather to MIN_LISTINGS
    try {
      const llmListing = await llmExtractListing(p.text, p.url, usageTracker);
      const listing = mergeStructured(llmListing, p.structured);
      if (listing) {
        listings.push({ ...listing, sourceUrl: listing.sourceUrl || p.url });
        logger.info('search', `Extracted: ${listing.title || listing.area || 'listing'} (RM${listing.price || '?'})${p.structured ? ' [scraped]' : ''}`);
      }
    } catch (e) {
      logger.warn('search', `Extraction failed for ${p.url.slice(0, 50)}: ${e.message}`);
    }
  }

  logger.info('search', `Extraction complete: ${listings.length} listings from ${candidatePages.length} pages`);
  return listings;
}

async function agenticGather(params, usageTracker = null) {
  const { destination, budget, pax, freeText, places } = params;
  const placeNames = (places || []).slice(0, 3).map(p => p.name);
  const targetLine = destination?.name
    ? `Destination: ${destination.name}`
    : placeNames.length
      ? `Search near these convenient transit hubs: ${placeNames.join(', ')}`
      : destination?.lat != null
        ? `Destination: ${destination.lat}, ${destination.lng}`
        : 'Destination: not specified — search generally across Klang Valley';
  const userMsg = `Find room rental listings with these criteria:
- ${targetLine}
- Budget: ${budget ? `RM${budget}/month` : 'no limit'}
- Pax: ${pax || 'not specified'}
- Preferences: ${freeText || 'none specified'}

Search the web now. Aim for AT LEAST 20 real listings: run several different searches (different
sites, different areas along the rail lines, room vs whole-unit wording), fetch the promising
pages, and keep going until you have 20+ or you genuinely run out of sources. Call done when finished.`;

  // Track fetched pages so we can extract listings after the agent finishes browsing
  const fetchedPages = []; // [{url, text, structured}]
  const authPrompts = []; // [{site, kind, reason}] — sites that need login/cookies

  // Interactive browse session (browse_open/click/type/scroll/read) — lazily opened
  // on first use, one per agentic-gather run, closed in the finally block below
  // regardless of how the run ends. `browseSessionFailed` avoids retrying a launch
  // that already failed once (e.g. Playwright unavailable) on every subsequent call.
  let browseSession = null;
  let browseSessionFailed = false;
  async function ensureBrowseSession() {
    if (browseSession) return browseSession;
    if (browseSessionFailed) return null;
    browseSession = await browse.openSession();
    if (!browseSession) browseSessionFailed = true;
    return browseSession;
  }
  function formatBrowseState(state) {
    if (!state) return 'Browse session unavailable (no headless browser here) — use web_search/fetch_page instead.';
    if (state.error) return state.error;
    const elementsText = state.elements.map(e =>
      `[${e.idx}] <${e.tag}${e.type ? ` type=${e.type}` : ''}>${e.text ? ' ' + e.text : ''}`
    ).join('\n');
    return `URL: ${state.url}\n\nPAGE TEXT (preview):\n${state.text}\n\nCLICKABLE/TYPEABLE ELEMENTS:\n${elementsText || '(none found)'}`;
  }

  const toolHandlers = {
    web_search: async (args) => {
      const results = await webSearch(args.query, 15);
      logger.info('search', `Agent searched: "${args.query.slice(0, 60)}" → ${results.length} results`);
      if (!results.length) return 'No results found. Try a different query.';
      return JSON.stringify(results.slice(0, 12).map(r => ({ url: r.url, snippet: r.snippet.slice(0, 200) })));
    },
    fetch_page: async (args) => {
      const page = await fetchListingDetail(args.url);
      if (page.blocked) {
        authPrompts.push(page.blocked);
        return `Blocked (${page.blocked.reason}). This site needs login cookies — skip this URL and try another source.`;
      }
      if (!page.text) return 'Failed to fetch page (blocked or not found).';
      fetchedPages.push({ url: args.url, text: page.text, structured: page.structured });
      logger.info('search', `Agent fetched: ${args.url.slice(0, 60)} (${page.text.length} chars, tier ${page.tier || '?'})${page.structured ? ' [scraped]' : ''}`);
      return page.text.slice(0, 6000); // cap for LLM context
    },
    browse_open: async (args) => {
      const session = await ensureBrowseSession();
      if (!session) return formatBrowseState(null);
      logger.info('search', `Agent browsing: opening ${String(args.url).slice(0, 70)}`);
      const state = await session.open(args.url).catch(e => ({ error: e.message.split('\n')[0] }));
      return formatBrowseState(state);
    },
    browse_click: async (args) => {
      const session = await ensureBrowseSession();
      if (!session) return formatBrowseState(null);
      const state = await session.click(args.index).catch(e => ({ error: e.message.split('\n')[0] }));
      return formatBrowseState(state);
    },
    browse_type: async (args) => {
      const session = await ensureBrowseSession();
      if (!session) return formatBrowseState(null);
      const state = await session.type(args.index, args.text, !!args.submit).catch(e => ({ error: e.message.split('\n')[0] }));
      return formatBrowseState(state);
    },
    browse_scroll: async () => {
      const session = await ensureBrowseSession();
      if (!session) return formatBrowseState(null);
      const state = await session.scroll().catch(e => ({ error: e.message.split('\n')[0] }));
      return formatBrowseState(state);
    },
    browse_read: async () => {
      const session = await ensureBrowseSession();
      if (!session) return 'No browse session open — use browse_open first.';
      const { url, text } = await session.readFull();
      if (!text || text.length < 100) return 'Page has little/no readable text — this may not be a real listing page.';
      fetchedPages.push({ url, text, structured: null });
      logger.info('search', `Agent read (browse session): ${url.slice(0, 60)} (${text.length} chars)`);
      return `Saved ${text.length} chars from ${url} for extraction.`;
    }
  };

  let toolCallsMade = 0, truncated = false, usage = null;
  try {
    ({ toolCallsMade, truncated, usage } = await callLLMWithTools(
      [
        { role: 'system', content: AGENT_SYS },
        { role: 'user', content: userMsg }
      ],
      AGENT_TOOLS,
      toolHandlers,
      {
        maxSteps: 28, // gather floor is MIN_LISTINGS (20) — the agent needs room for many searches + fetches
        timeoutMs: 45000,
        onStep: (msg) => logger.info('search', msg)
      }
    ));
  } finally {
    if (browseSession) await browseSession.close();
  }
  if (usageTracker) usageTracker.add('agentic_gather', usage);

  logger.info('search', `Agent finished browsing: ${fetchedPages.length} pages fetched, ${toolCallsMade} tool calls${truncated ? ' (truncated)' : ''}`);

  // Brief cooldown before extraction to avoid rate-limiting after the agent's burst of calls
  if (fetchedPages.length > 2) {
    logger.info('search', `Cooling down 2s before extraction…`);
    await new Promise(r => setTimeout(r, 2000));
  }

  // Extract listings from all fetched pages (the agent's job was to find & fetch;
  // extraction happens here sequentially to avoid overloading the LLM endpoint)
  let listings = [];
  if (fetchedPages.length) {
    listings = await extractFromFetchedPages(fetchedPages, usageTracker);
  }

  if (!listings.length) {
    logger.warn('search', `Agent gathered no listings from ${fetchedPages.length} fetched pages`);
    return { listings: [], authPrompts };
  }

  // post-process: add IDs, source, tier
  const processed = listings
    .filter(l => l && (l.title || l.area || l.price)) // skip empty
    .map(l => ({
      ...l,
      id: `live_${crypto.createHash('md5').update(l.sourceUrl || l.title || JSON.stringify(l)).digest('hex').slice(0, 10)}`,
      source: 'live',
      tier: l.area ? tierForArea(l.area) : 'outer_suburb',
    }));

  logger.info('search', `Agent gathered ${processed.length} listings (${toolCallsMade} tool calls, ${fetchedPages.length} pages fetched)`);
  return { listings: processed, authPrompts };
}

// ---------- main gather function ----------
// `prefsArg` shadows the module-level `prefs` singleton on purpose — server.js
// passes the same object in explicitly; kept as a param (rather than switching
// this function to the module-level import) to preserve the existing call
// signature `gatherListings(params, prefs)` used by server.js.
// `usageTracker` (optional, lib/llm.js createUsageTracker()) accumulates token
// usage from every LLM call made while gathering (agentic loop + per-page extract).
async function gatherListings(params, prefsArg, usageTracker = null, { skipAgentic = false, variantBudgetMs = 300000 } = {}) {
  const { destination, budget, pax, freeText, area, line, transportMode } = params;
  const key = cacheKey(destination, budget, pax, freeText, area, line, transportMode);

  // 1) exact cache (unchanged — same key, 30-min TTL)
  if (prefsArg) {
    const cached = prefsArg.getCache(key);
    if (cached && cached.length) {
      logger.info('search', `Cache hit (exact, ${cached.length} listings, key=${key.slice(0, 8)})`);
      return { listings: cached, source: 'cache', cached: true, cacheHit: false, authPrompts: [] };
    }
  }

  // 1b) SIMILARITY cache — a fuzzy structured-criteria layer on top of the exact
  // cache above (Option A, no embeddings). Only consulted on an exact-cache miss.
  if (prefsArg) {
    const similar = findSimilarCachedSearch({ destination, budget, pax, freeText, area, line, transportMode }, { ttlHours: CACHE_TTL_HOURS });
    if (similar) {
      logger.info('search', `Similarity cache hit (${similar.listings.length} listings, ${similar.ageMinutes}min old, searchCacheId=${similar.searchCacheId})`);
      return {
        listings: similar.listings, source: 'cache', cached: true, cacheHit: true,
        cacheAgeMinutes: similar.ageMinutes, staleExcluded: similar.staleCount, removedExcluded: similar.removedCount,
        authPrompts: []
      };
    }
  }

  // 2) AGENTIC SEARCH (if LLM configured) — LLM drives web_search + fetch_page + done
  let listings = [];
  let authPrompts = [];
  if (LLM_API_KEY && !skipAgentic) {
    logger.info('search', 'Starting agentic search (LLM tool-calling)…');
    try {
      const result = await logger.timed('search', 'agentic-gather', () => agenticGather(params, usageTracker));
      listings = result.listings;
      authPrompts = result.authPrompts;
    } catch (e) {
      logger.warn('search', `Agentic search failed: ${e.message}, falling back to pipeline`);
      listings = [];
    }
  }

  // 3) PIPELINE TOP-UP (if no LLM, or agentic search fell short of the gather floor).
  // The gather contract: every fetch strategy runs until the floor is met or it runs
  // dry — the agent harness / next strategy fills what the previous one missed.
  // Three query phrasings (room / whole-unit / rental), because one wording cannot
  // reach 20 sources on its own.
  if (listings.length < MIN_LISTINGS) {
    logger.info('search', listings.length
      ? `Agentic gather got ${listings.length}/${MIN_LISTINGS} — topping up via deterministic pipeline…`
      : 'Using deterministic pipeline (DuckDuckGo → fetch → extract)…');
    const gatherT0 = Date.now();
    for (const variant of [0, 1, 2]) {
      if (listings.length >= MIN_LISTINGS) break;
      if (Date.now() - gatherT0 > variantBudgetMs) { logger.warn('search', `gather time budget ${Math.round(variantBudgetMs/1000)}s reached at ${listings.length}/${MIN_LISTINGS} — stopping top-up`); break; }
      const result = await pipelineGather(params, usageTracker, { variant });
      const seenUrls = new Set(listings.map(l => l.sourceUrl).filter(Boolean));
      const extra = result.listings.filter(l => !l.sourceUrl || !seenUrls.has(l.sourceUrl));
      listings = [...listings, ...extra];
      authPrompts = [...authPrompts, ...result.authPrompts];
      logger.info('search', `variant ${variant}: +${extra.length} → ${listings.length}/${MIN_LISTINGS}`);
    }
  }

  if (listings.length < MIN_LISTINGS) {
    logger.warn('search', `Gather floor not met: ${listings.length}/${MIN_LISTINGS} listings (honest thin — sources ran dry, not padded)`);
  }

  authPrompts = dedupeAuthPrompts(authPrompts);

  // No seed-data fallback — a thin/empty live result is shown as-is (honest "found
  // fewer rooms" rather than padding the list with fabricated placeholder listings
  // that have no real source link. See data/listings.json's marketPriceBands, which
  // is unrelated and still used — only the fake `.listings` array was ever supplemented here).

  // 4) cache (30 min exact cache, unchanged) + similarity-cache layer + freshness seed
  if (prefsArg) {
    prefsArg.setCache(key, listings, 30);
    // ponytail-debt: the similarity-cache layer (getSimilarityCache + lib/freshness.js
    // sweep) has no direct test coverage and one caller — a candidate for deletion if
    // the exact cache proves sufficient. It produced real cache hits in the system
    // test, so it ships with this debt marker instead of being cut blind.
    prefsArg.setSimilarityCache({
      areaBucket: normalizeAreaBucket({ destination, area, line }),
      budget, pax, transportMode, freeText,
      keywords: [...keywordSet(freeText)],
      listings,
      resultsCount: listings.length
    });
    // We just fetched these pages successfully — seed listing_freshness as
    // 'fresh' now so the background sweep (lib/freshness.js) starts its
    // re-check clock from this confirmed-live moment rather than from never-checked.
    for (const l of listings) {
      if (l.sourceUrl) prefsArg.upsertFreshness({ sourceUrl: l.sourceUrl, status: 'fresh', httpStatus: 200 });
    }
    logger.info('search', `Cached ${listings.length} listings (30 min exact TTL + similarity-cache layer)`);
  }

  return { listings, source: 'live', authPrompts };
}

function dedupeAuthPrompts(prompts) {
  const seen = new Set();
  return prompts.filter(p => {
    if (!p || seen.has(p.site)) return false;
    seen.add(p.site);
    return true;
  });
}

// ---------- deterministic pipeline (fallback) ----------
async function pipelineGather(params, usageTracker = null, { variant = 0 } = {}) {
  const { destination, budget, pax, freeText, places } = params;
  const query = buildSearchQuery(places, budget, pax, freeText, destination?.name, variant);
  logger.info('search', `Searching web: "${query.slice(0, 80)}"`);

  const searchResults = await webSearch(query, 30);

  const propertyDomains = ['mudah.my', 'propertyguru', 'iproperty', 'roomz', 'edgeprop', 'propsocial', 'facebook.com', 'carousell', 'roomgrabs', 'speedhome', 'rentola', 'ibilik'];
  const filtered = searchResults.filter(r =>
    propertyDomains.some(d => r.url.includes(d)) || /rent|room|condo|house|apartment/i.test(r.snippet)
  );
  logger.info('search', `Found ${searchResults.length} web results, ${filtered.length} property-related`);

  if (!filtered.length) return { listings: [], authPrompts: [] };

  // A page we couldn't fetch (blocked, or fetched-but-nothing-usable-extracted) still
  // has a REAL search-result snippet from `webSearch` above — a real title, a real
  // description fragment, and critically a real `sourceUrl` (unlike the old fabricated
  // seed data, this is genuine web content, just thinner than a full page). Used to be
  // thrown away whenever a page was blocked, and only used at all when no LLM was
  // configured — meaning a fully-blocked site produced zero results even though we had
  // real data in hand the whole time. `fromSnippetOnly: true` marks it honestly.
  function snippetFallbackListing(r) {
    if (!r.snippet) return null;
    // Search-result snippets are frequently a site's own category/search page too
    // (e.g. "Find 189 Room For Rent in Petaling Jaya on PropertyGuru...") — same
    // rejection idea as looksLikeRealListing, unanchored since the phrase sits
    // mid-sentence in a snippet rather than being the whole title.
    if (CATEGORY_PAGE_PHRASE_RE.test(r.snippet)) return null;
    // A snippet-only result must carry a real price ("RM ..."). Category-page snippets
    // almost never do; without it the user gets a linkless-feeling card with no price,
    // no coordinates and nothing to act on (found in the 2026-12-16 system test).
    const price = extractPriceFromSnippet(r.snippet);
    if (price == null) return null;
    const obj = {
      id: `live_${crypto.createHash('md5').update(r.url).digest('hex').slice(0, 10)}`,
      source: 'live',
      sourceUrl: r.url,
      title: r.snippet.slice(0, 80) || 'Listing from web',
      description: r.snippet,
      area: extractAreaFromSnippet(r.snippet) || destination?.name || places?.[0]?.name,
      tier: 'outer_suburb',
      price,
      roomType: /master/i.test(r.snippet) ? 'master' : /middle/i.test(r.snippet) ? 'middle' : null,
      fromSnippetOnly: true,
    };
    // the snippet head becomes the title — run it through the same real-listing gate
    // as everything else (it was dodging the verb/count shapes)
    return looksLikeRealListing(obj) ? obj : null;
  }

  const toFetch = filtered.slice(0, 20);
  const listings = [];
  const authPrompts = [];
  for (const r of toFetch) {
    const page = await fetchListingDetail(r.url);
    if (page.blocked) {
      authPrompts.push(page.blocked);
      const fallback = snippetFallbackListing(r);
      if (fallback) {
        listings.push(fallback);
        logger.info('search', `${page.blocked.site} blocked ${r.url.slice(0, 50)} — using search-snippet only: "${fallback.title.slice(0, 50)}"`);
      }
      continue;
    }
    if (!page.text || page.text.length < 100) {
      const fallback = snippetFallbackListing(r);
      if (fallback) listings.push(fallback);
      continue;
    }

    let llmListing = null;
    if (LLM_API_KEY) {
      llmListing = await llmExtractListing(page.text, r.url, usageTracker);
    }
    const listing = mergeStructured(llmListing, page.structured);

    if (listing) {
      listing.id = `live_${crypto.createHash('md5').update(r.url).digest('hex').slice(0, 10)}`;
      listing.source = 'live';
      listing.sourceUrl = r.url;
      listing.tier = listing.area ? tierForArea(listing.area) : 'outer_suburb';
      if (!listing.description && r.snippet) listing.description = r.snippet;
      listings.push(listing);
      logger.info('search', `Extracted: ${listing.title || listing.area || 'listing'} (RM${listing.price || '?'})${page.structured ? ' [scraped]' : ''}`);
    } else {
      const fallback = snippetFallbackListing(r);
      if (fallback) listings.push(fallback);
    }
  }
  return { listings, authPrompts };
}

// ---------- paste-a-listing mode ----------
async function parsePastedListing(textOrUrl) {
  let pageText = textOrUrl;
  let structured = null;
  if (/^https?:\/\//.test(textOrUrl)) {
    logger.info('search', `Paste mode: fetching ${textOrUrl}`);
    const page = await fetchListingDetail(textOrUrl);
    if (page.blocked) {
      return { error: `${page.blocked.site} needs login — add cookies for it in Site logins, then try again.`, authPrompt: page.blocked };
    }
    if (!page.text) return { error: 'Could not fetch that URL.' };
    pageText = page.text;
    structured = page.structured;
  }

  if (LLM_API_KEY) {
    const llmListing = await llmExtractListing(pageText, textOrUrl);
    const listing = mergeStructured(llmListing, structured);
    if (listing) {
      listing.id = `paste_${crypto.createHash('md5').update(textOrUrl).digest('hex').slice(0, 10)}`;
      listing.source = 'paste';
      listing.sourceUrl = /^https?:\/\//.test(textOrUrl) ? textOrUrl : null;
      listing.tier = listing.area ? tierForArea(listing.area) : 'outer_suburb';
      return { listing };
    }
  }

  return {
    listing: {
      id: `paste_${crypto.createHash('md5').update(textOrUrl).digest('hex').slice(0, 10)}`,
      source: 'paste',
      sourceUrl: /^https?:\/\//.test(textOrUrl) ? textOrUrl : null,
      title: 'Pasted listing',
      description: pageText.slice(0, 1000),
      area: extractAreaFromSnippet(pageText) || null,
      tier: 'outer_suburb',
      price: extractPriceFromSnippet(pageText),
      roomType: /master/i.test(pageText) ? 'master' : /middle/i.test(pageText) ? 'middle' : null,
    }
  };
}

// ---------- helpers ----------
function tierForArea(area) {
  const a = (area || '').toLowerCase();
  const bands = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'listings.json'), 'utf8')).marketPriceBands.tiers;
  for (const [tier, def] of Object.entries(bands)) {
    if (def.areas.some(x => a.includes(x.toLowerCase()) || x.toLowerCase().includes(a))) return tier;
  }
  return 'outer_suburb';
}

function extractPriceFromSnippet(text) {
  const m = text.match(/rm\s*?(\d[\d,]+)/i);
  if (m) return parseInt(m[1].replace(/,/g, ''), 10);
  return null;
}

function extractAreaFromSnippet(text) {
  const areas = ['KLCC', 'Bukit Bintang', 'Mont Kiara', 'Bangsar', 'Mid Valley', 'Brickfields',
    'Cheras', 'Petaling Jaya', 'PJ', 'Subang Jaya', 'Sunway', 'Puchong', 'Shah Alam',
    'Damansara', 'Kepong', 'Serdang', 'Setapak', 'Sentul', 'Sri Hartamas', 'Ampang',
    'Wangsa Maju', 'Taman Melawati', 'Titiwangsa', 'Kajang', 'Cyberjaya', 'Putrajaya'];
  for (const a of areas) {
    if (new RegExp(`\\b${a}\\b`, 'i').test(text)) return a;
  }
  return null;
}

module.exports = {
  gatherListings,
  parsePastedListing,
  duckDuckGoSearch,
  bingSearch,
  searxngSearch,
  webSearch,
  fetchPageText,
  fetchListingDetail,
  jinaReaderFetch,
  pipelineGather,
  looksLikeJsShell,
  looksLikeRealListing,
  mergeStructured,
  buildSearchQuery,
  cacheKey,
  findSimilarCachedSearch,
  CACHE_TTL_HOURS,
};

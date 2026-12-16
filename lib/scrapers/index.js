/**
 * lib/scrapers/index.js — registry of dedicated per-site scrapers + shared helpers
 * for bot-wall/login-wall detection and attaching stored site cookies.
 *
 * Dedicated scrapers: iProperty, PropertyGuru, Carousell, EdgeProp.
 * Mudah.my is deliberately NOT scraped: its robots.txt states "It is expressly
 * forbidden to use spiders or other automated methods to access mudah.my" — the
 * generic DuckDuckGo → fetch → LLM-extract fallback is used for it instead (same
 * as before this change), and this is flagged in the report as a ToS decision for
 * the owner, not something silently worked around here.
 */

const iproperty = require('./iproperty');
const propertyguru = require('./propertyguru');
const carousell = require('./carousell');
const edgeprop = require('./edgeprop');
const roomgrabs = require('./roomgrabs');
const ibilik = require('./ibilik');
const { genericIsRemoved } = require('./_shared');

const SCRAPERS = [iproperty, propertyguru, carousell, edgeprop, roomgrabs, ibilik];

// Sites we recognize for the credentials UI even though we don't scrape them
// (Mudah: ToS-blocked; FB Marketplace: frequently gated behind login, no
// dedicated scraper written this round but cookies still help the generic path).
const KNOWN_SITES = [
  { key: 'iproperty', label: 'iProperty.com.my', hasScraper: true },
  { key: 'propertyguru', label: 'PropertyGuru.com.my', hasScraper: true },
  { key: 'carousell', label: 'Carousell', hasScraper: true },
  { key: 'edgeprop', label: 'EdgeProp.my', hasScraper: true },
  { key: 'roomgrabs', label: 'RoomGrabs.com', hasScraper: true },
  { key: 'ibilik', label: 'iBilik.com', hasScraper: true },
  { key: 'mudah', label: 'Mudah.my', hasScraper: false, note: 'robots.txt forbids automated scraping — not scraped by Compass', tosBlocksAutomation: true },
  { key: 'facebook', label: 'Facebook Marketplace', hasScraper: false, note: 'requires login; cookies used for generic fetch only' },
  // No dedicated scraper written yet — recognized so cookies/"needs login" messaging
  // and the generic tier-2/tier-3 fetch path still work for them.
  { key: 'speedhome', label: 'Speedhome.com', hasScraper: false, note: 'no dedicated scraper yet — read via generic fetch + LLM extraction' },
  { key: 'rentola', label: 'Rentola.com.my', hasScraper: false, note: 'no dedicated scraper yet — read via generic fetch + LLM extraction' },
];

function findScraperForUrl(url) {
  if (!siteScrapersEnabled()) return null;
  try {
    for (const s of SCRAPERS) {
      if (s.match(url)) return s;
    }
  } catch { /* invalid URL */ }
  return null;
}

// Site-specific scrapers (iProperty, PropertyGuru, Carousell, EdgeProp, RoomZ/roomgrabs,
// ibilik) are OFF by default: those sites' terms may forbid automated access, so the
// generic web-search path (agentic search → DuckDuckGo/SearXNG → fetch → extract) is
// the default. Set COMPASS_SITE_SCRAPERS=on to enable them — personal use only,
// check each site's terms first.
let _warnedScrapersOff = false;
function siteScrapersEnabled() {
  const on = (process.env.COMPASS_SITE_SCRAPERS || 'off').toLowerCase() === 'on';
  if (!on && !_warnedScrapersOff) {
    _warnedScrapersOff = true;
    try { require('../logger').warn('search', 'site scrapers disabled (default) — generic web-search path only. Set COMPASS_SITE_SCRAPERS=on to enable (respect each site\'s terms).'); } catch { /* logger unavailable in some contexts */ }
  }
  return on;
}

// Best-effort host → site-key mapping for sites without a dedicated scraper
// (used so cookies + "needs login" messaging still work for them). Falls back
// to the bare hostname for anything else, so a site auto-discovered via
// detectBlocked() (see fetchListingPage) can have a cookie saved against that
// same key and have it attached on the next fetch — not just the pre-known
// KNOWN_SITES entries.
function siteKeyForUrl(url) {
  const scraper = findScraperForUrl(url);
  if (scraper) return scraper.key;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('mudah.my')) return 'mudah';
    if (host.includes('facebook.com')) return 'facebook';
    if (host.endsWith('speedhome.com')) return 'speedhome';
    if (host.endsWith('rentola.com.my') || host.endsWith('rentola.com')) return 'rentola';
    return host;
  } catch { /* invalid URL */ }
  return null;
}

// Signatures of bot-protection interstitials / login walls seen across these
// sites (Cloudflare managed challenge, iProperty's own "Bot Protection" page,
// generic captcha/sign-in copy). Kept broad on purpose — false positives just
// mean we skip a low-value LLM extraction call on junk HTML.
const BLOCK_SIGNATURES = [
  { re: /<title>\s*Just a moment/i, reason: 'Cloudflare bot-protection challenge' },
  { re: /<title>\s*Bot Protection/i, reason: 'Site bot-protection interstitial' },
  { re: /Enable JavaScript and cookies to continue/i, reason: 'JS challenge page' },
  { re: /challenges\.cloudflare\.com/i, reason: 'Cloudflare challenge script' },
  { re: /verify you are human/i, reason: 'Human-verification challenge' },
  { re: /Access Denied|Request unsuccessful/i, reason: 'Access denied by site' },
];

const LOGIN_WALL_SIGNATURES = [
  { re: /log\s?in to (see|view) (this|the) (listing|photos|post)/i, reason: 'Login required to view listing' },
  { re: /you must log in to continue/i, reason: 'Login required' },
  { re: /please sign in to view/i, reason: 'Login required' },
];

/**
 * Inspect a fetched page (status + html) for bot-wall / login-wall signatures.
 * Returns null if the page looks like normal content, otherwise
 * { blocked: true, kind: 'bot'|'login', reason }.
 */
function detectBlocked(html, status) {
  if (status === 403 || status === 429) {
    for (const sig of BLOCK_SIGNATURES) {
      if (sig.re.test(html || '')) return { blocked: true, kind: 'bot', reason: sig.reason };
    }
    return { blocked: true, kind: 'bot', reason: `HTTP ${status}` };
  }
  for (const sig of BLOCK_SIGNATURES) {
    if (sig.re.test(html || '')) return { blocked: true, kind: 'bot', reason: sig.reason };
  }
  for (const sig of LOGIN_WALL_SIGNATURES) {
    if (sig.re.test(html || '')) return { blocked: true, kind: 'login', reason: sig.reason };
  }
  return null;
}

// Sites whose ToS explicitly prohibits automated access, even where the
// machine-readable robots.txt Disallow rules don't literally cover a given
// path (Mudah.my's robots.txt has a plain-English "no spiders" preamble that a
// standard robots.txt parser wouldn't catch — see lib/robots.js). Headless
// rendering is a heavier, more bot-like footprint than a single static fetch,
// so this is checked in addition to robots.txt before any tier-3 render.
function isTosBlockedForAutomation(url) {
  const key = siteKeyForUrl(url);
  const site = KNOWN_SITES.find(s => s.key === key);
  return !!site?.tosBlocksAutomation;
}

/**
 * Is the listing at `url` gone? Delegates to the matching dedicated scraper's
 * own isRemoved(html, status) when one exists (site-specific removal wording),
 * otherwise falls back to the generic 404/410 + common-phrase check. Used by
 * the freshness sweep (lib/freshness.js) after re-fetching a sourceUrl.
 */
function isRemoved(html, status, url) {
  const scraper = findScraperForUrl(url);
  if (scraper && typeof scraper.isRemoved === 'function') {
    try { return scraper.isRemoved(html, status); } catch { /* fall through to generic */ }
  }
  return genericIsRemoved(html, status);
}

module.exports = {
  SCRAPERS,
  KNOWN_SITES,
  findScraperForUrl,
  siteKeyForUrl,
  detectBlocked,
  isTosBlockedForAutomation,
  isRemoved,
};

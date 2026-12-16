/**
 * lib/render.js — tier-3 headless render fallback for JS-rendered listing pages
 * (SPAs, infinite scroll, "load more") where a plain fetch returns an empty shell.
 *
 * `playwright` is an optional, HEAVY dependency (~100MB+ Chromium binary,
 * requires `npx playwright install chromium`). It's required lazily so Compass
 * boots and tiers 1-2 keep working even if the package/browser isn't installed —
 * `isAvailable()` is the graceful-degradation check every caller must use before
 * calling `renderPage`.
 */
const logger = require('./logger');

// Stealth-wrapped chromium (playwright-extra + puppeteer-extra-plugin-stealth) for the
// tier-3 headless render — patches the fingerprint leaks (navigator.webdriver, headless
// UA string, missing plugin arrays, etc.) that make vanilla headless Chromium easy for
// Cloudflare-style bot detection to flag before it even gets to a JS challenge. Falls
// back to plain `playwright` if the stealth packages aren't installed for some reason,
// so this degrades the same way every other optional dependency in this file does.
let chromium = null;
try {
  const { chromium: stealthChromium } = require('playwright-extra');
  const StealthPlugin = require('puppeteer-extra-plugin-stealth');
  stealthChromium.use(StealthPlugin());
  chromium = stealthChromium;
} catch {
  try {
    chromium = require('playwright').chromium;
  } catch {
    chromium = null; // Playwright not installed at all — tier 3 stays unavailable, no crash
  }
}

let browserPromise = null;

function isAvailable() {
  return !!chromium;
}

// Prefer the machine's real installed Chrome (`channel: 'chrome'`) over Playwright's
// own bundled Chromium build — a real Chrome binary carries a less-automation-flagged
// fingerprint even with the stealth patches above (this is also why browser-use, the
// leading open-source browser-automation agent, drives real Chrome via raw CDP rather
// than wrapping Playwright's bundled build). Falls back to the bundled Chromium when
// real Chrome isn't installed on this machine — same graceful-degradation shape as
// every other optional layer in this file, decided once and cached in browserPromise
// for the life of the process.
async function launchChromium(opts) {
  try {
    return await chromium.launch({ ...opts, channel: 'chrome' });
  } catch (e) {
    logger.info('search', `Real Chrome not available (${e.message.split('\n')[0]}) — using Playwright's bundled Chromium instead`);
    return chromium.launch(opts);
  }
}

async function getBrowser() {
  if (!chromium) return null;
  if (!browserPromise) {
    browserPromise = launchChromium({ headless: true }).catch((e) => {
      browserPromise = null; // allow retry on next call instead of caching a dead promise
      throw e;
    });
  }
  return browserPromise;
}

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/**
 * Render a URL in headless Chromium and return the fully-rendered HTML, or
 * null if Playwright isn't installed or the render fails for any reason
 * (caller falls back to the tier-2 static text it already has).
 */
async function renderPage(url, { timeoutMs = 20000, userAgent } = {}) {
  if (!isAvailable()) return null;
  let browser;
  try {
    browser = await getBrowser();
  } catch (e) {
    logger.warn('search', `Playwright browser launch failed: ${e.message}`);
    return null;
  }

  let context;
  try {
    // Prefer a per-site stored UA (the browser that solved that site's Cloudflare
    // challenge) so a rendered cookie-gated page matches the same fingerprint;
    // fall back to a generic desktop UA otherwise.
    context = await browser.newContext({ userAgent: userAgent || DESKTOP_UA, viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    try {
      // Most SPA listing pages settle well before full networkidle (analytics
      // beacons / polling keep the network "busy" indefinitely on some sites),
      // so this is a best-effort wait, not a hard requirement.
      await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 8000) });
    } catch { /* proceed with whatever rendered so far */ }
    try {
      // One scroll nudge to trigger lazy-loaded / infinite-scroll content below the fold.
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
    } catch { /* non-fatal */ }
    return await page.content();
  } catch (e) {
    logger.warn('search', `Headless render failed for ${url.slice(0, 70)}: ${e.message}`);
    return null;
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

/** Close the shared browser instance (used on server shutdown / tests). */
async function closeBrowser() {
  if (!browserPromise) return;
  try {
    const b = await browserPromise;
    await b.close();
  } catch { /* ignore */ }
  browserPromise = null;
}

/**
 * Launch a HEADED (visible) Chromium window navigated to `url`, for the
 * "login handoff" flow: the user logs in / passes a Cloudflare check normally
 * in a real window, then a capture step reads the resulting cookies. This is
 * a separate browser instance from the shared headless one used by
 * renderPage() — it's short-lived and owned by whichever caller opened it
 * (closed via the returned `browser.close()` once cookies are captured, or on
 * timeout if the user never comes back).
 *
 * Deliberately does NOT set a custom `userAgent` on the context — the whole
 * point is to capture the UA of a real browser as Chromium naturally presents
 * it, since that's the UA Cloudflare bound the cookie to.
 *
 * Returns null if Playwright isn't installed, or if launching a headed
 * browser fails (most commonly: no display available, e.g. a headless
 * server/CI box) — callers should fall back to the paste-cookie+UA flow.
 */
async function launchHeaded(url, { timeoutMs = 20000 } = {}) {
  if (!isAvailable()) return null;
  let browser;
  try {
    // Bundled Chromium, NOT launchChromium()'s real-Chrome channel: this window is
    // a human logging in, not a scrape needing anti-bot stealth, and real Chrome.app
    // on macOS/Linux doesn't quit when its last window closes (dock/background
    // behavior) — so closing this window never looked closed and the process
    // leaked until the 10min timeout. Bundled Chromium has no such background
    // life: closing the window ends the process and fires 'disconnected' for real.
    browser = await chromium.launch({ headless: false });
  } catch (e) {
    logger.warn('search', `Headed browser launch failed (no display?): ${e.message}`);
    return null;
  }
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    } catch (e) {
      logger.warn('search', `Headed navigation to ${url.slice(0, 70)} failed (window still open): ${e.message}`);
    }
    return { browser, context, page };
  } catch (e) {
    logger.warn('search', `Headed context setup failed: ${e.message}`);
    await browser.close().catch(() => {});
    return null;
  }
}

// ---------- FlareSolverr (optional, self-hosted Cloudflare-challenge solver) ----------
// A separate Docker service (ghcr.io/flaresolverr/flaresolverr) purpose-built for
// solving Cloudflare's JS/managed challenges — uses undetected-chromedriver under the
// hood, a harder-to-fingerprint browser than our own stealth-Playwright above. Tried as
// a LAST resort after our own headless render still comes back blocked (see
// lib/search.js's fetchListingDetail) — a separate process/service call is slower than
// an in-process render, so it's not worth trying first. Purely optional: no
// FLARESOLVERR_URL configured (or the service unreachable) and this just returns null,
// same graceful-degradation shape as every other optional dependency in this file.
async function renderViaFlareSolverr(url, { timeoutMs = 60000, userAgent } = {}) {
  const base = process.env.FLARESOLVERR_URL;
  if (!base) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs + 5000); // give FlareSolverr's own maxTimeout room to fire first
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cmd: 'request.get',
        url,
        maxTimeout: timeoutMs,
        ...(userAgent ? { userAgent } : {}) // FlareSolverr accepts a UA override
      }),
      signal: controller.signal
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`FlareSolverr ${res.status}`);
    const data = await res.json();
    if (data.status !== 'ok' || !data.solution?.response) {
      logger.warn('search', `FlareSolverr did not solve ${new URL(url).hostname}: ${data.message || data.status}`);
      return null;
    }
    return {
      html: data.solution.response,
      cookies: data.solution.cookies || [],
      userAgent: data.solution.userAgent || null
    };
  } catch (e) {
    clearTimeout(t);
    logger.warn('search', `FlareSolverr request failed: ${e.message}`);
    return null;
  }
}

function flareSolverrAvailable() {
  return !!process.env.FLARESOLVERR_URL;
}

module.exports = { isAvailable, getBrowser, renderPage, closeBrowser, launchHeaded, renderViaFlareSolverr, flareSolverrAvailable };

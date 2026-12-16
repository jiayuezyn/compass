/**
 * lib/browse.js — interactive browse session for the agentic search loop
 * (browse_open / browse_click / browse_type / browse_scroll / browse_read tools
 * in lib/search.js).
 *
 * Unlike renderPage() (one-shot: navigate, grab HTML, close context), a Session
 * keeps ONE real page open across multiple LLM tool calls so the agent can actually
 * use a site the way a human does — type into its search box, click a result,
 * scroll for more — instead of guessing at a pre-built category URL. This is the
 * concept behind browser-use (github.com/browser-use/browser-use): give the LLM a
 * numbered list of clickable/typeable elements on the current page (it can't see
 * pixels, only text) and let it act by index.
 *
 * One session per agentic-gather run (lib/search.js creates + closes it), reusing
 * the same stealth + real-Chrome-preferring browser instance as renderPage
 * (lib/render.js's getBrowser()) — no separate browser launch/config here.
 */
const render = require('./render');
const logger = require('./logger');

const MAX_ELEMENTS = 40; // cap how many interactive elements go to the LLM per turn
const PREVIEW_CHARS = 1500; // short preview shown after each action (token economy)
const FULL_READ_CHARS = 8000; // full extraction depth on browse_read — matches fetch_page's cap

// Injected into the page once per turn: tags every visible interactive element with a
// stable index the LLM can reference in browse_click/browse_type, and returns a short
// {idx, tag, type, text} description for each — the LLM's only way to "see" the page,
// since this loop is text-only (no screenshots/vision).
function enumerateInteractive(maxEls) {
  const candidates = Array.from(document.querySelectorAll(
    'a[href], button, input, select, textarea, [role="button"], [role="link"], [onclick]'
  ));
  const out = [];
  for (const el of candidates) {
    if (out.length >= maxEls) break;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const idx = out.length;
    el.setAttribute('data-agent-idx', String(idx));
    const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ').trim().slice(0, 80);
    out.push({ idx, tag: el.tagName.toLowerCase(), type: el.type || null, text: text || null });
  }
  return out;
}

// ---------- humanized input ----------
// Anti-bot behavioral analysis (Cloudflare/DataDome style) scores the SEQUENCE of
// mouse events: instant teleports, constant velocity, dead-center clicks, and
// fixed delays are bot signatures. page.fill() is worse — it sets .value directly
// and fires no keystrokes at all. These helpers drive the same CDP input pipeline
// Playwright uses (events arrive isTrusted:true) but along a bezier path with
// overshoot and jittered timing — the ghost-cursor model.
function bezierPoint(t, from, cp, to) {
  const u = 1 - t;
  return {
    x: u * u * from.x + 2 * u * t * cp.x + t * t * to.x,
    y: u * u * from.y + 2 * u * t * cp.y + t * t * to.y
  };
}

const rand = (min, max) => min + Math.random() * (max - min);

/**
 * Move the mouse along a human-like bezier path from `from` to `to`, then click.
 * Control point is pulled off the straight line; target gets a small overshoot
 * leg then corrects back — the way a real hand lands on a button. All delays
 * jittered; never fixed.
 */
async function humanMoveAndClick(page, from, to) {
  const cp = {
    x: (from.x + to.x) / 2 + rand(-150, 150),
    y: (from.y + to.y) / 2 + rand(-100, 100)
  };
  // small overshoot past the target, then correct back — like a hand that
  // under-steers and adjusts
  const overshoot = { x: to.x + rand(-8, 8), y: to.y + rand(-8, 8) };
  const cpOver = {
    x: (cp.x + overshoot.x) / 2 + rand(-40, 40),
    y: (cp.y + overshoot.y) / 2 + rand(-40, 40)
  };
  const steps = Math.floor(rand(12, 28));
  for (let i = 1; i <= steps; i++) {
    const p = bezierPoint(i / steps, from, cp, overshoot);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(rand(6, 22));
  }
  for (let i = 1; i <= 4; i++) {
    const p = bezierPoint(i / 4, overshoot, cpOver, to);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(rand(15, 35));
  }
  await page.mouse.click(to.x, to.y);
  return to; // new cursor position, for the session's next move
}

// A plausible starting cursor position if this session hasn't moved yet —
// somewhere mid-page, not (0,0).
function defaultMousePos(viewport) {
  return { x: rand(0.2, 0.8) * (viewport?.width || 1366), y: rand(0.2, 0.6) * (viewport?.height || 900) };
}

class Session {
  constructor(context, page) {
    this.context = context;
    this.page = page;
    this.closed = false;
    this.lastMouse = null; // tracked so consecutive human moves continue from where the cursor "is"
  }

  async pageText(maxChars) {
    try {
      const text = await this.page.evaluate(() => document.body?.innerText || '');
      return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
    } catch {
      return ''; // page mid-navigation or closed — best effort
    }
  }

  // Turn-by-turn state returned after every action: short text preview + the
  // clickable/typeable element list. NOT the full page (see readFull for that) —
  // keeps token cost down across a multi-step browse session.
  async describe() {
    const [text, elements] = await Promise.all([
      this.pageText(PREVIEW_CHARS),
      this.page.evaluate(enumerateInteractive, MAX_ELEMENTS).catch(() => [])
    ]);
    return { url: this.page.url(), text, elements };
  }

  // Full-depth read for the page the agent has decided IS a real listing — this is
  // what actually feeds extraction, same depth as fetch_page's extractTextFromHtml cap.
  async readFull() {
    return { url: this.page.url(), text: await this.pageText(FULL_READ_CHARS) };
  }

  async open(url) {
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    try { await this.page.waitForLoadState('networkidle', { timeout: 6000 }); } catch { /* best effort */ }
    return this.describe();
  }

  // Humanized click: scroll into view, pick a jittered point inside the element
  // (never dead-center), bezier-move the cursor there, click. Falls back to plain
  // page.click if anything in the human path misses (element moved, covered, etc.)
  // — reliability beats realism on the fallback.
  async click(idx) {
    const selector = `[data-agent-idx="${idx}"]`;
    try {
      const el = this.page.locator(selector).first();
      await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      const box = await el.boundingBox({ timeout: 3000 });
      if (!box) throw new Error('no bounding box');
      const to = {
        x: box.x + box.width * rand(0.3, 0.7),
        y: box.y + box.height * rand(0.3, 0.7)
      };
      const from = this.lastMouse || defaultMousePos(this.page.viewportSize());
      await this.page.waitForTimeout(rand(150, 600)); // think-time before acting
      this.lastMouse = await humanMoveAndClick(this.page, from, to);
    } catch {
      try {
        await this.page.click(selector, { timeout: 5000 });
      } catch (e) {
        return { error: `Could not click element ${idx}: ${e.message.split('\n')[0]}` };
      }
    }
    // A click might navigate (new page) or just update the current one (SPA route,
    // expand a panel) — wait for either, but don't fail the whole action if neither
    // settles quickly (e.g. a click that opens a new tab instead).
    try { await this.page.waitForLoadState('networkidle', { timeout: 6000 }); } catch { /* best effort */ }
    return this.describe();
  }

  // Humanized typing: human-click into the field first, then type per-key with
  // jittered delays (page.fill fires no keystrokes at all — detectable and skips
  // every keydown-driven autocomplete/React onChange nuance).
  async type(idx, text, submit) {
    const selector = `[data-agent-idx="${idx}"]`;
    try {
      await this.click(idx); // humanized focus
      await this.page.keyboard.press('Control+A').catch(() => {});
      await this.page.keyboard.press('Delete').catch(() => {});
      for (const ch of text) {
        await this.page.keyboard.type(ch);
        await this.page.waitForTimeout(rand(40, 140));
      }
      if (submit) await this.page.keyboard.press('Enter');
    } catch (e) {
      try {
        await this.page.fill(selector, text, { timeout: 5000 });
        if (submit) await this.page.press(selector, 'Enter');
      } catch (e2) {
        return { error: `Could not type into element ${idx}: ${e2.message.split('\n')[0]}` };
      }
    }
    if (submit) {
      try { await this.page.waitForLoadState('networkidle', { timeout: 8000 }); } catch { /* best effort */ }
    }
    return this.describe();
  }

  async scroll() {
    try {
      await this.page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.9));
      await this.page.waitForTimeout(1000); // let lazy-load/infinite-scroll content arrive
    } catch { /* ignore */ }
    return this.describe();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.context.close().catch(() => {});
  }
}

// Returns null (never throws) if Playwright/the browser isn't available — callers
// fall back to web_search/fetch_page, same graceful-degradation shape as the rest
// of the render/browse stack.
async function openSession(userAgent) {
  let browser;
  try {
    browser = await render.getBrowser();
  } catch (e) {
    logger.warn('search', `browse: browser launch failed: ${e.message}`);
    return null;
  }
  if (!browser) return null;
  try {
    const context = await browser.newContext({
      userAgent: userAgent || undefined,
      viewport: { width: 1366, height: 900 }
    });
    const page = await context.newPage();
    return new Session(context, page);
  } catch (e) {
    logger.warn('search', `browse: context/page setup failed: ${e.message}`);
    return null;
  }
}

module.exports = { openSession, bezierPoint };

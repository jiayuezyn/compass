/**
 * lib/scrapers/edgeprop.js — dedicated scraper for edgeprop.my listing pages.
 *
 * EdgeProp is a Drupal-based site. robots.txt (checked 2026-08-13) disallows only
 * admin/module/theme internals — property listing pages are NOT disallowed. In
 * practice, though, /rent/* and /sale/* search+listing paths sit behind a Cloudflare
 * "Just a moment…" managed challenge, so a plain fetch is usually blocked (see
 * ../scrapers/index.js detectBlocked()). This scraper still runs whenever a fetch
 * succeeds (e.g. with a real cf_clearance cookie pasted into Site logins).
 */

const cheerio = require('cheerio');
const { genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)edgeprop\.my$/i.test(new URL(url).hostname);
}

// EdgeProp's own "Property Not Found" / expired-listing page, on top of generic markers.
function isRemoved(html, status) {
  if (genericIsRemoved(html, status)) return true;
  return /property not found|this listing has expired/i.test(html || '');
}

function scrape(html, url) {
  const $ = cheerio.load(html);
  const out = { sourceUrl: url, scraperSite: 'edgeprop' };

  // EdgeProp emits schema.org JSON-LD on listing detail pages.
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.name && !out.title) out.title = item.name;
        if (item.description && !out.description) out.description = String(item.description).slice(0, 500);
        const offerPrice = item.offers?.price || item.price;
        if (offerPrice && !out.price) out.price = parseInt(String(offerPrice).replace(/[^\d]/g, ''), 10) || undefined;
        const addr = item.address;
        if (addr && !out.area) out.area = addr.addressLocality || addr.addressRegion || null;
        if (item.image && !out.images) out.images = Array.isArray(item.image) ? item.image.slice(0, 6) : [item.image];
      }
    } catch { /* not valid JSON-LD, ignore */ }
  });

  // Fallback: common EdgeProp DOM selectors (best-effort; site markup changes over time).
  if (!out.title) out.title = $('h1').first().text().trim() || undefined;
  if (!out.price) {
    const priceText = $('[class*="price"]').first().text();
    const m = priceText.match(/RM\s?([\d,]+)/i);
    if (m) out.price = parseInt(m[1].replace(/,/g, ''), 10);
  }
  if (!out.area) {
    const loc = $('[class*="address"], [class*="location"]').first().text().trim();
    if (loc) out.area = loc.slice(0, 60);
  }
  if (!out.description) {
    const desc = $('[class*="description"]').first().text().trim();
    if (desc) out.description = desc.slice(0, 500);
  }

  const bodyText = $('body').text();
  if (/master\s*room/i.test(bodyText)) out.roomType = 'master';
  else if (/middle\s*room/i.test(bodyText)) out.roomType = 'middle';
  if (/metered|sub[- ]?meter/i.test(bodyText)) out.electric = 'metered';
  else if (/flat rate|all[- ]?in/i.test(bodyText)) out.electric = 'flat_rate';
  if (/air[- ]?cond|aircon\b/i.test(bodyText)) out.ac = true;
  if (/furnished/i.test(bodyText) && !/unfurnished/i.test(bodyText)) out.furnished = true;

  const meaningfulFields = ['title', 'price', 'area', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null; // let the caller fall back to generic extraction
  return out;
}

module.exports = { key: 'edgeprop', label: 'EdgeProp.my', match, scrape, isRemoved };

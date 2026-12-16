/**
 * lib/scrapers/carousell.js — dedicated scraper for carousell.com.my listing pages.
 *
 * robots.txt (checked 2026-08-13) disallows /search/ and any URL with a query
 * string, but does NOT disallow plain item-detail paths (e.g. /p/<slug>-<id>) —
 * so scraping an individual listing page (never the search/results page) is within
 * the stated policy. In practice Carousell fronts nearly all requests, including
 * its own homepage, with a Cloudflare managed challenge from this environment, so
 * live fetches are usually blocked (see detectBlocked() in ./index.js). Carousell
 * is a React SPA that server-renders an embedded Next.js data blob for SEO, which
 * is what this scraper targets.
 */

const cheerio = require('cheerio');
const { genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)carousell\.com(\.my)?$/i.test(new URL(url).hostname);
}

// Carousell marks sold/expired listings with "sold" or "this listing is unavailable".
function isRemoved(html, status) {
  if (genericIsRemoved(html, status)) return true;
  return /this listing (is|has been) (sold|unavailable)|listing unavailable/i.test(html || '');
}

function scrape(html, url) {
  const $ = cheerio.load(html);
  const out = { sourceUrl: url, scraperSite: 'carousell' };

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.name && !out.title) out.title = item.name;
        if (item.description && !out.description) out.description = String(item.description).slice(0, 500);
        const offerPrice = item.offers?.price;
        if (offerPrice && !out.price) out.price = parseInt(String(offerPrice).replace(/[^\d]/g, ''), 10) || undefined;
        if (Array.isArray(item.image) && !out.images) out.images = item.image.slice(0, 6);
        else if (typeof item.image === 'string' && !out.images) out.images = [item.image];
      }
    } catch { /* ignore */ }
  });

  $('script#__NEXT_DATA__').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const listing = findListingLike(data);
      if (listing) {
        out.title = out.title || listing.title;
        out.price = out.price || (listing.price?.amount ? Math.round(listing.price.amount) : undefined);
        out.description = out.description || (listing.description || '').toString().slice(0, 500);
      }
    } catch { /* ignore */ }
  });

  if (!out.title) out.title = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim() || undefined;
  if (!out.description) out.description = $('meta[property="og:description"]').attr('content') || undefined;
  if (!out.price) {
    const m = $('body').text().match(/RM\s?([\d,]+)/i);
    if (m) out.price = parseInt(m[1].replace(/,/g, ''), 10);
  }

  const bodyText = $('body').text();
  if (/master\s*room/i.test(bodyText)) out.roomType = 'master';
  else if (/middle\s*room/i.test(bodyText)) out.roomType = 'middle';

  const meaningfulFields = ['title', 'price', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null;
  return out;
}

function findListingLike(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return null;
  if (typeof node.title === 'string' && node.price) return node;
  for (const key of Object.keys(node)) {
    const found = findListingLike(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

module.exports = { key: 'carousell', label: 'Carousell', match, scrape, isRemoved };

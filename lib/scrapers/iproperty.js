/**
 * lib/scrapers/iproperty.js — dedicated scraper for iproperty.com.my listing pages.
 *
 * robots.txt (checked 2026-08-13) permits generic property listing pages (it only
 * disallows /cdn-cgi/, /international, /useracc, /l/*, and a few query patterns).
 * In practice the site fronts most requests with its own "Bot Protection"
 * interstitial (non-Cloudflare, keyed off request fingerprinting) — a plain fetch
 * from this environment is reliably blocked. This scraper is written against the
 * REA-Group-family markup pattern (JSON-LD + a `__NEXT_DATA__`-style embedded
 * state blob, both common on iProperty/PropertyGuru's shared platform) and runs
 * whenever a fetch gets through (e.g. with a pasted browser cookie).
 */

const cheerio = require('cheerio');
const { findListingNode, parsePrice, genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)iproperty\.com\.my$/i.test(new URL(url).hostname);
}

// iProperty-specific removal wording (REA-Group-family platform), on top of the
// generic 404/410 + common-phrase check.
function isRemoved(html, status) {
  if (genericIsRemoved(html, status)) return true;
  return /this (property|listing) is no longer available|property (could not be found|not found)|listing has expired/i.test(html || '');
}

function scrape(html, url) {
  const $ = cheerio.load(html);
  const out = { sourceUrl: url, scraperSite: 'iproperty' };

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
        if (item.address && !out.area) out.area = item.address.addressLocality || item.address.addressRegion || null;
      }
    } catch { /* ignore */ }
  });

  // iProperty (and PropertyGuru, same platform family) embed a Next.js state blob.
  $('script#__NEXT_DATA__').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const listing = findListingNode(data);
      if (listing) {
        out.title = out.title || listing.title || listing.name;
        out.price = out.price || parsePrice(listing.price || listing.priceLabel);
        out.area = out.area || listing.area || listing.suburb || listing.location;
        out.description = out.description || (listing.description || listing.summary || '').toString().slice(0, 500);
        if (Array.isArray(listing.images) && !out.images) out.images = listing.images.slice(0, 6);
        if (listing.lat && listing.lng) { out.lat = listing.lat; out.lng = listing.lng; }
        if (listing.bedrooms && !out.pax) out.pax = listing.bedrooms;
      }
    } catch { /* not present / not parseable, ignore */ }
  });

  if (!out.title) out.title = $('h1').first().text().trim() || undefined;
  if (!out.price) {
    const m = $('body').text().match(/RM\s?([\d,]+)\s*(?:\/\s*mo|per month|monthly)?/i);
    if (m) out.price = parseInt(m[1].replace(/,/g, ''), 10);
  }

  const bodyText = $('body').text();
  if (/master\s*room/i.test(bodyText)) out.roomType = 'master';
  else if (/middle\s*room/i.test(bodyText)) out.roomType = 'middle';
  if (/attached bathroom|en-?suite/i.test(bodyText)) out.bathroom = 'attached';
  else if (/shared bathroom/i.test(bodyText)) out.bathroom = 'shared';
  if (/metered|sub[- ]?meter/i.test(bodyText)) out.electric = 'metered';

  const meaningfulFields = ['title', 'price', 'area', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null;
  return out;
}

module.exports = { key: 'iproperty', label: 'iProperty.com.my', match, scrape, isRemoved };

/**
 * lib/scrapers/propertyguru.js — dedicated scraper for propertyguru.com.my listing pages.
 *
 * propertyguru.com.my puts a Cloudflare managed-challenge in front of essentially
 * every request from this environment — even /robots.txt returns "Just a moment…".
 * That means we cannot confirm the ToS/robots posture live; treat as blocked by
 * default (see detectBlocked() in ./index.js) and only attempt this scraper when a
 * fetch actually gets through (e.g. a real browser's cf_clearance cookie was pasted
 * into Site logins). Same REA-Group-family markup shape as iProperty.
 */

const cheerio = require('cheerio');
const { findListingNode, parsePrice, genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)propertyguru\.com\.my$/i.test(new URL(url).hostname);
}

// Same REA-Group-family removal wording as iProperty, plus PropertyGuru's own
// "Property Not Found" listing-expired page.
function isRemoved(html, status) {
  if (genericIsRemoved(html, status)) return true;
  return /this listing is no longer available|property not found|listing has expired/i.test(html || '');
}

function scrape(html, url) {
  const $ = cheerio.load(html);
  const out = { sourceUrl: url, scraperSite: 'propertyguru' };

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.name && !out.title) out.title = item.name;
        if (item.description && !out.description) out.description = String(item.description).slice(0, 500);
        const offerPrice = item.offers?.price || item.price;
        if (offerPrice && !out.price) out.price = parsePrice(offerPrice);
        if (item.address && !out.area) out.area = item.address.addressLocality || item.address.addressRegion || null;
      }
    } catch { /* ignore */ }
  });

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
      }
    } catch { /* ignore */ }
  });

  if (!out.title) out.title = $('h1').first().text().trim() || undefined;
  const bodyText = $('body').text();
  if (!out.price) {
    const m = bodyText.match(/RM\s?([\d,]+)\s*(?:\/\s*mo|per month|monthly)?/i);
    if (m) out.price = parseInt(m[1].replace(/,/g, ''), 10);
  }
  if (/master\s*room/i.test(bodyText)) out.roomType = 'master';
  else if (/middle\s*room/i.test(bodyText)) out.roomType = 'middle';
  if (/metered|sub[- ]?meter/i.test(bodyText)) out.electric = 'metered';

  const meaningfulFields = ['title', 'price', 'area', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null;
  return out;
}

module.exports = { key: 'propertyguru', label: 'PropertyGuru.com.my', match, scrape, isRemoved };

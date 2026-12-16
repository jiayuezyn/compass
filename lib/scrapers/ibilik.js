/**
 * lib/scrapers/ibilik.js — dedicated scraper for ibilik.com listing pages.
 *
 * iBilik has no robots.txt (checked 2026-08-24 — 404) and a plain fetch from this
 * environment succeeds with no Cloudflare challenge. Listing pages are server-rendered
 * (TanStack Start) and emit a proper schema.org `Product`+`Accommodation` JSON-LD block
 * with price/currency, address, geo coordinates (!), images, and an amenityFeature list —
 * richer than most of the other dedicated scrapers, and geo means listings from here skip
 * a separate geocoding step entirely. roomType/bathroom/electric/furnished aren't schema
 * fields here, so those still come from regexing the title+description text, same
 * approach as lib/scrapers/roomgrabs.js.
 */

const { parsePrice, genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)ibilik\.com$/i.test(new URL(url).hostname);
}

function isRemoved(html, status) {
  return genericIsRemoved(html, status);
}

// The page emits multiple <script type="application/ld+json"> blocks (Organization,
// WebSite, and the actual listing) — find the one that's the listing itself.
function findListingLd(html) {
  const re = /<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[1]);
      const type = data?.['@type'];
      const isListing = type === 'Product' || type === 'Accommodation' ||
        (Array.isArray(type) && (type.includes('Product') || type.includes('Accommodation')));
      if (isListing && data.offers) return data;
    } catch { /* not JSON, or a non-listing block — keep scanning */ }
  }
  return null;
}

function scrape(html, url) {
  const ld = findListingLd(html);
  if (!ld) return null;

  const out = { sourceUrl: url, scraperSite: 'ibilik' };
  out.title = ld.name || undefined;

  const offer = ld.offers?.priceSpecification || ld.offers;
  if (offer?.price != null) out.price = parsePrice(offer.price);

  const addr = ld.address;
  if (addr) out.area = [addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ') || undefined;

  if (ld.geo?.latitude != null && ld.geo?.longitude != null) {
    out.lat = ld.geo.latitude;
    out.lng = ld.geo.longitude;
  }

  if (Array.isArray(ld.image) && ld.image.length) out.images = ld.image;

  out.description = (ld.description || '').trim().slice(0, 500) || undefined;

  const text = `${ld.name || ''} ${ld.description || ''}`.toLowerCase();
  if (/master\s*room/.test(text)) out.roomType = 'master';
  else if (/middle\s*room/.test(text)) out.roomType = 'middle';
  else if (/(small|single)\s*room/.test(text)) out.roomType = 'small';
  if (/(attached|private)\s*(bathroom|toilet)|en-?suite/.test(text)) out.bathroom = 'attached';
  else if (/shared\s*(bathroom|toilet)/.test(text)) out.bathroom = 'shared';
  if (/metered|sub[- ]?meter/.test(text)) out.electric = 'metered';
  else if (/flat rate|all[- ]?in/.test(text)) out.electric = 'flat_rate';
  if (/fully furnished|furnished/.test(text)) out.furnished = true;
  else if (/unfurnished/.test(text)) out.furnished = false;

  const meaningfulFields = ['title', 'price', 'area', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null;
  return out;
}

module.exports = { key: 'ibilik', label: 'iBilik.com', match, scrape, isRemoved };

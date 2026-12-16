/**
 * lib/scrapers/_shared.js — helpers shared by the REA-Group-family scrapers
 * (iproperty.js, propertyguru.js run on the same underlying platform/markup).
 */

// Walk a Next.js __NEXT_DATA__ tree looking for a node that looks like a listing
// (has both a title-ish and price-ish field). Depth-capped to avoid pathological trees.
function findListingNode(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return null;
  const hasTitle = typeof node.title === 'string' || typeof node.name === 'string';
  const hasPrice = node.price != null || node.priceLabel != null;
  if (hasTitle && hasPrice) return node;
  for (const key of Object.keys(node)) {
    const found = findListingNode(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function parsePrice(v) {
  if (v == null) return undefined;
  const m = String(v).match(/([\d,]+)/);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : undefined;
}

// HTTP statuses that mean "gone" regardless of body content.
const REMOVED_STATUS_CODES = new Set([404, 410]);

// Phrasing seen across Malaysian property/classifieds sites when a listing has
// been taken down, rented out, or expired. Kept broad on purpose — a false
// positive here just means a listing is excluded from a cache hit and gets
// re-gathered live, which is always safe; a false negative means a dead
// listing lingers until the next sweep confirms it, which is the acceptable
// failure mode for a freshness *check* (not the source of truth for removal).
const GENERIC_REMOVED_SIGNATURES = [
  /no longer available/i,
  /listing (has been |was )?removed/i,
  /this (listing|property|ad|post) (is|has been) (no longer available|removed|deleted|expired|unavailable)/i,
  /property has been (rented|taken|let out)/i,
  /(room|unit|property) (has been |is )?(already )?(taken|rented out|sold)/i,
  /this (ad|advert|listing) (has expired|is expired)/i,
  /page not found/i,
  /nothing (was )?found/i,
];

/** Best-effort, site-agnostic "is this listing gone?" check — used as the
 *  fallback for sites without a dedicated scraper, and as a baseline inside
 *  each dedicated scraper's own isRemoved(). */
function genericIsRemoved(html, status) {
  if (REMOVED_STATUS_CODES.has(status)) return true;
  return GENERIC_REMOVED_SIGNATURES.some(re => re.test(html || ''));
}

module.exports = { findListingNode, parsePrice, genericIsRemoved, REMOVED_STATUS_CODES };

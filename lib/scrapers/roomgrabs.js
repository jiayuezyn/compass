/**
 * lib/scrapers/roomgrabs.js — dedicated scraper for roomgrabs.com listing pages.
 *
 * RoomGrabs is a WordPress site (WPUF — WP User Frontend — classifieds plugin).
 * robots.txt (checked 2026-08-14) only disallows /wp-admin/ — listing pages are
 * not blocked, and a plain fetch from this environment succeeds (no Cloudflare
 * challenge seen). Listing pages don't emit a Product/Offer JSON-LD (only a
 * BreadcrumbList), so this scraper reads WPUF's own structured field list —
 * `<ul class="wpuf_customs"><li class="wpuf-field-data">` rows, each a
 * `<label>Field name:</label>value` pair — which is the real source of truth
 * for price, room type, furnishing, etc. Breadcrumb JSON-LD is used for the
 * area (the second-to-last crumb, since the last one just repeats the title).
 */

const cheerio = require('cheerio');
const { parsePrice, genericIsRemoved } = require('./_shared');

function match(url) {
  return /(^|\.)roomgrabs\.com$/i.test(new URL(url).hostname);
}

// A pulled-down WPUF classified ad typically falls back to WordPress's standard
// 404 template ("Nothing Found") or WPUF's own "this ad has expired" copy.
function isRemoved(html, status) {
  if (genericIsRemoved(html, status)) return true;
  return /this ad has expired|ad has been (deleted|removed)/i.test(html || '');
}

// Read the WPUF field list into a lowercase-label -> value map, e.g.
// { 'monthly rental (rm)': '1300', 'room type': 'Whole Unit', ... }
function readWpufFields($) {
  const fields = {};
  $('li.wpuf-field-data').each((_, el) => {
    const $el = $(el);
    const label = $el.find('label').first().text().trim().replace(/:\s*$/, '').toLowerCase();
    if (!label) return;
    const clone = $el.clone();
    clone.find('label').remove();
    fields[label] = clone.text().trim();
  });
  return fields;
}

// Breadcrumb JSON-LD: [..., "Kuchai Lama", "<same as page title>"] — area is the
// second-to-last crumb.
function areaFromBreadcrumb($) {
  let area = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (area) return;
    try {
      const data = JSON.parse($(el).contents().text());
      const graph = Array.isArray(data['@graph']) ? data['@graph'] : [data];
      for (const node of graph) {
        if (node?.['@type'] !== 'BreadcrumbList') continue;
        const items = node.itemListElement;
        if (Array.isArray(items) && items.length >= 2) {
          area = items[items.length - 2]?.item?.name || null;
        }
      }
    } catch { /* ignore */ }
  });
  return area;
}

function scrape(html, url) {
  const $ = cheerio.load(html);
  const out = { sourceUrl: url, scraperSite: 'roomgrabs' };
  const fields = readWpufFields($);

  out.title = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim() || undefined;
  if (out.title) out.title = out.title.replace(/\s*\|\s*RoomGrabs\s*$/i, '').trim();

  if (fields['monthly rental (rm)']) out.price = parsePrice(fields['monthly rental (rm)']);
  if (!out.price) {
    const m = ($('meta[property="og:description"]').attr('content') || '').match(/RM\s?([\d,]+)/i);
    if (m) out.price = parseInt(m[1].replace(/,/g, ''), 10);
  }

  out.area = areaFromBreadcrumb($) || undefined;

  if (fields['description']) {
    const descHtml = cheerio.load(`<div>${fields['description']}</div>`);
    out.description = descHtml('div').text().trim().slice(0, 500) || undefined;
  }
  if (!out.description) out.description = $('meta[property="og:description"]').attr('content') || undefined;

  const ogImage = $('meta[property="og:image"]').attr('content');
  if (ogImage) out.images = [ogImage];

  if (fields['no. of bedrooms']) {
    const n = parseInt(fields['no. of bedrooms'], 10);
    if (!Number.isNaN(n)) out.pax = n;
  }

  if (/fully furnished|partially furnished/i.test(fields['furnishing'] || '')) out.furnished = true;
  else if (/unfurnished/i.test(fields['furnishing'] || '')) out.furnished = false;

  const bodyText = $('body').text();
  if (/master\s*room/i.test(bodyText)) out.roomType = 'master';
  else if (/middle\s*room/i.test(bodyText)) out.roomType = 'middle';
  if (/attached bathroom|en-?suite/i.test(bodyText)) out.bathroom = 'attached';
  else if (/shared bathroom/i.test(bodyText)) out.bathroom = 'shared';
  if (/metered|sub[- ]?meter/i.test(bodyText)) out.electric = 'metered';
  else if (/flat rate|all[- ]?in/i.test(bodyText)) out.electric = 'flat_rate';

  const meaningfulFields = ['title', 'price', 'area', 'description'].filter(k => out[k]);
  if (!meaningfulFields.length) return null;
  return out;
}

module.exports = { key: 'roomgrabs', label: 'RoomGrabs.com', match, scrape, isRemoved };

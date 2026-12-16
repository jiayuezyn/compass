#!/usr/bin/env node
// Flag test: site scrapers off by default (generic web-search path only),
// COMPASS_SITE_SCRAPERS=on enables them. Run: node --test test/scrapers-flag.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const scrapers = require('../lib/scrapers');

const IPROPERTY_URL = 'https://www.iproperty.com.my/rent/listing-1';

test('site scrapers are OFF by default (findScraperForUrl returns null)', () => {
  delete process.env.COMPASS_SITE_SCRAPERS;
  assert.equal(scrapers.findScraperForUrl(IPROPERTY_URL), null);
});

test('COMPASS_SITE_SCRAPERS=on re-enables the dedicated scrapers', () => {
  process.env.COMPASS_SITE_SCRAPERS = 'on';
  const s = scrapers.findScraperForUrl(IPROPERTY_URL);
  assert.ok(s, 'expected an iproperty scraper match');
  assert.equal(s.key, 'iproperty');
  delete process.env.COMPASS_SITE_SCRAPERS;
});

test('cookie site-key mapping still works with scrapers off (hostname fallback)', () => {
  delete process.env.COMPASS_SITE_SCRAPERS;
  assert.equal(scrapers.siteKeyForUrl(IPROPERTY_URL), 'www.iproperty.com.my');
});

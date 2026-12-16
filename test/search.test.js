/**
 * Pure-logic tests for lib/search.js — no network calls. Covers looksLikeRealListing/
 * mergeStructured, the guard against category/aggregate pages and stray page-chrome
 * (ads, nav) getting extracted as if they were a single room listing.
 *
 * Both bugs here were caught live in the app: a RoomGrabs page's h1-fallback scraper
 * pulled an embedded AliExpress ad's heading as the listing "title" (nothing else —
 * no price, no description); a PropertyGuru category page ("26 Houses for Rent at
 * Menara Bintang Goldhill") got extracted as if it were one room, with a bogus
 * aggregate price and no description/pax.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { looksLikeRealListing, mergeStructured } = require('../lib/search');

// ---------- looksLikeRealListing ----------
test('looksLikeRealListing: title alone with no price/description is rejected (the AliExpress-ad case)', () => {
  assert.equal(looksLikeRealListing({ title: 'Aliexpress', sourceUrl: 'https://roomgrabs.com/x' }), false);
});

test('looksLikeRealListing: a real listing with a description (no price yet) passes', () => {
  assert.equal(looksLikeRealListing({ title: 'Master room in Bangsar', description: 'Nice room near LRT' }), true);
});

test('looksLikeRealListing: a real listing with a price (no description yet) passes', () => {
  assert.equal(looksLikeRealListing({ title: 'Master room in Bangsar', price: 900 }), true);
});

test('looksLikeRealListing: an aggregate "N houses for rent" title is rejected even with price+description present (the PropertyGuru category-page case)', () => {
  assert.equal(looksLikeRealListing({
    title: '26 Houses for Rent at Menara Bintang Goldhill',
    price: 4499,
    description: 'undefined'
  }), false);
});

test('looksLikeRealListing: "150 Rooms for Rent" and "4,427 Room for Rent - Houses" (comma thousands) are both rejected', () => {
  assert.equal(looksLikeRealListing({ title: '150 Rooms for Rent in Cheras', price: 800 }), false);
  assert.equal(looksLikeRealListing({ title: '4,427 Room for Rent - Houses in Malaysia', price: 800 }), false);
});

test('looksLikeRealListing: aggregate shapes that dodged the original regexes are rejected (found in the 2026-12-16 system test)', () => {
  // "N unit(s) OF X for Rent" — word between the count and "for rent" broke the old adjacency
  assert.equal(looksLikeRealListing({ title: '31 unit (s) of Apartments for Rent in Bukit Bintang, KL City Centre', description: 'meta description text' }), false);
  // "Search N houses … for Rent" — "and other properties" between noun and "for rent"
  assert.equal(looksLikeRealListing({ title: 'Search 1,674 houses and other properties for Rent in Bukit Bintang', description: 'meta text' }), false);
  // "Find a room for rent …" — no digits at all
  assert.equal(looksLikeRealListing({ title: 'Find a room for rent or list rooms, properties and car parks in Malaysia', description: 'meta text' }), false);
  // "View N Apartments for Rent…" — "Apartments" was missing from the noun list
  assert.equal(looksLikeRealListing({ title: 'View 32 Apartments for Rent in Bukit Bintang', description: 'meta text' }), false);
});

test('looksLikeRealListing: real listings that merely mention search-words mid-title still pass', () => {
  assert.equal(looksLikeRealListing({ title: 'Master room in Bangsar', price: 900 }), true);
  assert.equal(looksLikeRealListing({ title: 'Near LRT - Room for Rent at Kuchai (no search verb opener)', price: 900 }), true);
});

test('looksLikeRealListing: a genuine title mentioning a number is not falsely rejected', () => {
  assert.equal(looksLikeRealListing({ title: 'Room 2B for rent near KLCC', price: 900 }), true);
});

test('looksLikeRealListing: null/undefined listing is rejected', () => {
  assert.equal(looksLikeRealListing(null), false);
  assert.equal(looksLikeRealListing(undefined), false);
});

// ---------- mergeStructured ----------
test('mergeStructured: scraper-only weak result (title, nothing else) is rejected, not passed through', () => {
  const result = mergeStructured(null, { title: 'Aliexpress', sourceUrl: 'https://roomgrabs.com/x' });
  assert.equal(result, null);
});

test('mergeStructured: scraper-only result with real signal (price) passes through', () => {
  const result = mergeStructured(null, { title: 'Master room', price: 1200 });
  assert.ok(result);
  assert.equal(result.price, 1200);
});

test('mergeStructured: scraper fields win over LLM fields on overlap, but LLM fields fill gaps', () => {
  const llm = { title: 'LLM title', price: 999, description: 'LLM description' };
  const scraped = { price: 1200 }; // scraper found price, nothing else
  const result = mergeStructured(llm, scraped);
  assert.equal(result.price, 1200); // scraper wins
  assert.equal(result.title, 'LLM title'); // LLM fills the gap
  assert.equal(result.description, 'LLM description');
});

test('mergeStructured: an aggregate category-page result (scraper title + price, no real description) is rejected', () => {
  const result = mergeStructured(null, { title: '26 Houses for Rent at Menara Bintang Goldhill', price: 4499 });
  assert.equal(result, null);
});

test('mergeStructured: no scraper data at all falls through to the LLM result unchanged (still gated)', () => {
  const llm = { title: 'Master room', price: 900 };
  assert.deepEqual(mergeStructured(llm, null), llm);
  assert.equal(mergeStructured({ title: 'Aliexpress' }, null), null);
});

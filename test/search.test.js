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

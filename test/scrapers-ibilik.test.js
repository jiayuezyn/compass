/**
 * lib/scrapers/ibilik.js tests, against synthetic fixture pages that mimic ibilik.com's
 * JSON-LD structure (test/fixtures/ibilik-listing-*.html). All fixture data is invented —
 * no real listing content, names or contacts. No network calls.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ibilik = require('../lib/scrapers/ibilik');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('ibilik.match: recognizes ibilik.com URLs, rejects others', () => {
  assert.equal(ibilik.match('https://www.ibilik.com/room-rentals/abc/some-title'), true);
  assert.equal(ibilik.match('https://ibilik.com/room-rentals/abc/some-title'), true);
  assert.equal(ibilik.match('https://www.mudah.my/some-listing'), false);
});

test('ibilik.scrape: extracts price, area, geo, and title from the listing JSON-LD (fixture 1)', () => {
  const html = fixture('ibilik-listing-1.html');
  const out = ibilik.scrape(html, 'https://www.ibilik.com/room-rentals/fixture-id/master-room-fixture-near-klcc');
  assert.ok(out);
  assert.equal(out.price, 850);
  assert.match(out.title, /Master Room Near KLCC/);
  assert.equal(out.area, 'KL City Centre, Kuala Lumpur');
  assert.ok(Math.abs(out.lat - 3.156885) < 1e-6);
  assert.ok(Math.abs(out.lng - 101.71211) < 1e-6);
  assert.ok(out.description && out.description.length > 0);
});

test('ibilik.scrape: room-type/bathroom inferred from title+description text (fixture 2)', () => {
  const html = fixture('ibilik-listing-2.html');
  const out = ibilik.scrape(html, 'https://www.ibilik.com/room-rentals/fixture-id-2/zero-deposit-master-room-fixture');
  assert.ok(out);
  assert.equal(out.roomType, 'master');
  assert.equal(out.bathroom, 'attached'); // "private toilet" in the title
});

test('ibilik.scrape: a page with no listing JSON-LD returns null (falls through to tier 2)', () => {
  const html = '<html><head><title>iBilik</title></head><body>not a listing page</body></html>';
  assert.equal(ibilik.scrape(html, 'https://www.ibilik.com/room-rentals'), null);
});

test('ibilik.isRemoved: delegates to the generic removed-listing check', () => {
  assert.equal(ibilik.isRemoved('<html>Page Not Found</html>', 200), true);
  assert.equal(ibilik.isRemoved('<html>a perfectly normal listing page</html>', 200), false);
  assert.equal(ibilik.isRemoved('', 404), true);
});

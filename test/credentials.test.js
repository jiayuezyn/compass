/**
 * lib/credentials.js — tests for the possibly_expired persistence added so Site logins
 * can flag a stale cookie before a search runs, not just via the mid-search authPrompts
 * banner. Runs against the real SQLite DB (same as the rest of the app — no DI layer
 * exists to swap it), under a throwaway site key that's deleted again in `after()` so
 * this never leaves test data behind in data/compass.db.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const credentials = require('../lib/credentials');

const TEST_SITE = '__test_expiry_site__';

test.after(() => {
  credentials.deleteCookie(TEST_SITE);
});

test('credentials: a freshly saved cookie starts with possiblyExpired=false', () => {
  credentials.setCookie(TEST_SITE, 'session=abc123', 'TestUA/1.0');
  const sites = credentials.listSites();
  const rec = sites.find(s => s.site === TEST_SITE);
  assert.ok(rec);
  assert.equal(rec.possiblyExpired, false);
  assert.equal(rec.lastCheckedAt, null);
});

test('credentials: markPossiblyExpired flags the site and stamps lastCheckedAt', () => {
  credentials.setCookie(TEST_SITE, 'session=abc123', 'TestUA/1.0');
  credentials.markPossiblyExpired(TEST_SITE);
  const rec = credentials.listSites().find(s => s.site === TEST_SITE);
  assert.equal(rec.possiblyExpired, true);
  assert.ok(rec.lastCheckedAt);
});

test('credentials: markVerified clears a previously-set expiry flag', () => {
  credentials.setCookie(TEST_SITE, 'session=abc123', 'TestUA/1.0');
  credentials.markPossiblyExpired(TEST_SITE);
  credentials.markVerified(TEST_SITE);
  const rec = credentials.listSites().find(s => s.site === TEST_SITE);
  assert.equal(rec.possiblyExpired, false);
});

test('credentials: saving a fresh cookie resets a stale flag from a previous cookie', () => {
  credentials.setCookie(TEST_SITE, 'session=old', 'TestUA/1.0');
  credentials.markPossiblyExpired(TEST_SITE);
  credentials.setCookie(TEST_SITE, 'session=new', 'TestUA/1.0'); // user pastes a fresh cookie
  const rec = credentials.listSites().find(s => s.site === TEST_SITE);
  assert.equal(rec.possiblyExpired, false);
});

test('credentials: marking a non-existent site is a safe no-op', () => {
  assert.doesNotThrow(() => credentials.markPossiblyExpired('__no_such_site__'));
  assert.doesNotThrow(() => credentials.markVerified('__no_such_site__'));
});

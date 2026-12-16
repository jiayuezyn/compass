/**
 * lib/credentials.js — per-site login cookies for auth-aware scraping.
 *
 * Some rental sites (iProperty, PropertyGuru, FB Marketplace, sometimes Mudah)
 * gate listings behind a login or a bot-protection challenge that a real browser
 * session's cookies can get past. The user pastes a cookie string per site into
 * the "Site logins" modal; it's encrypted at rest (AES-256-GCM, key generated
 * locally on first run, file permissions 0600) and attached to that site's
 * requests only. Raw cookie values are NEVER logged or returned by any API
 * response — only site/updatedAt metadata leaves this module.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db } = require('./preferences');

const KEY_PATH = path.join(__dirname, '..', 'data', '.cred.key');

function loadOrCreateKey() {
  if (fs.existsSync(KEY_PATH)) return fs.readFileSync(KEY_PATH);
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_PATH, key, { mode: 0o600 });
  return key;
}

const KEY = loadOrCreateKey();

db.exec(`
  CREATE TABLE IF NOT EXISTS site_credentials (
    site TEXT PRIMARY KEY,
    cookie_enc TEXT NOT NULL,   -- hex ciphertext
    iv TEXT NOT NULL,           -- hex
    tag TEXT NOT NULL,          -- hex auth tag
    ua TEXT,                    -- browser User-Agent that solved the site's challenge (not sensitive)
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Migrations for DBs created before these columns existed.
const existingCols = db.prepare(`PRAGMA table_info(site_credentials)`).all().map(c => c.name);
if (!existingCols.includes('ua')) {
  db.exec(`ALTER TABLE site_credentials ADD COLUMN ua TEXT`);
}
// possibly_expired: set when a fetch sent this exact stored cookie and still got walled
// (lib/search.js's fetchListingPage) — a much stronger stale-cookie signal than "blocked",
// since it means the cookie itself (not just a missing/mismatched UA) stopped working.
// Cleared the next time a fetch using this cookie succeeds. Surfaced in GET /api/credentials
// so the Site logins modal can flag it *before* a search runs, not just via the
// mid-search authPrompts banner (which only fires if that site happens to get fetched).
if (!existingCols.includes('possibly_expired')) {
  db.exec(`ALTER TABLE site_credentials ADD COLUMN possibly_expired INTEGER NOT NULL DEFAULT 0`);
}
if (!existingCols.includes('last_checked_at')) {
  db.exec(`ALTER TABLE site_credentials ADD COLUMN last_checked_at TEXT`);
}

const stmt = {
  upsert: db.prepare(`INSERT INTO site_credentials (site, cookie_enc, iv, tag, ua, updated_at, possibly_expired, last_checked_at)
    VALUES (@site, @cookie_enc, @iv, @tag, @ua, datetime('now'), 0, NULL)
    ON CONFLICT(site) DO UPDATE SET cookie_enc = @cookie_enc, iv = @iv, tag = @tag, ua = @ua, updated_at = datetime('now'), possibly_expired = 0, last_checked_at = NULL`),
  get: db.prepare('SELECT * FROM site_credentials WHERE site = ?'),
  all: db.prepare('SELECT site, ua, updated_at, possibly_expired, last_checked_at FROM site_credentials ORDER BY site'),
  del: db.prepare('DELETE FROM site_credentials WHERE site = ?'),
  setExpiryFlag: db.prepare(`UPDATE site_credentials SET possibly_expired = @flag, last_checked_at = datetime('now') WHERE site = @site`),
};

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { enc: enc.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

function decrypt(row) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(row.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(row.tag, 'hex'));
  const dec = Buffer.concat([decipher.update(Buffer.from(row.cookie_enc, 'hex')), decipher.final()]);
  return dec.toString('utf8');
}

const credentials = {
  /**
   * Save (or replace) the cookie string for a site, along with the browser
   * User-Agent that solved that site's challenge (e.g. Cloudflare cf_clearance
   * is bound to UA + IP — sending a different UA gets the cookie rejected).
   * Cookie is never logged; `ua` is plain text (not sensitive).
   */
  setCookie(site, cookieString, ua) {
    if (!site || typeof cookieString !== 'string' || !cookieString.trim()) {
      throw new Error('site and cookie string are required');
    }
    const { enc, iv, tag } = encrypt(cookieString.trim());
    stmt.upsert.run({ site, cookie_enc: enc, iv, tag, ua: (typeof ua === 'string' && ua.trim()) || null });
  },

  /** Get { cookie, ua } for a site, or null if none saved. */
  getCookie(site) {
    const row = stmt.get.get(site);
    if (!row) return null;
    try { return { cookie: decrypt(row), ua: row.ua || null }; } catch { return null; }
  },

  hasCookie(site) {
    return !!stmt.get.get(site);
  },

  deleteCookie(site) {
    stmt.del.run(site);
  },

  /** Mark a site's saved cookie as likely stale — a fetch sent it and still got walled. */
  markPossiblyExpired(site) {
    if (stmt.get.get(site)) stmt.setExpiryFlag.run({ site, flag: 1 });
  },

  /** Clear the stale flag — a fetch sent this cookie and it worked. */
  markVerified(site) {
    if (stmt.get.get(site)) stmt.setExpiryFlag.run({ site, flag: 0 });
  },

  /** Metadata only (site + UA + when saved/checked + expiry flag) — never the cookie value. */
  listSites() {
    return stmt.all.all().map(r => ({
      site: r.site, ua: r.ua || null, updatedAt: r.updated_at,
      possiblyExpired: !!r.possibly_expired, lastCheckedAt: r.last_checked_at || null
    }));
  },
};

module.exports = credentials;

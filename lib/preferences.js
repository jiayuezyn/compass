/**
 * lib/preferences.js — SQLite store for Compass interactions & preferences.
 *
 * The agent does NOT store listings. It stores *signals*:
 *  - searches:      every search query + parsed criteria + result count
 *  - interactions:   listing viewed / saved / rejected + match score at the time
 *  - preferences:    aggregated preference signals (for collaborative filtering)
 *
 * This data trains the agent's memory over time — "users who want X also tend to
 * prefer Y" — without keeping stale listing data.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'compass.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// ---------- schema ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    destination TEXT,
    dest_lat REAL,
    dest_lng REAL,
    budget REAL,
    pax INTEGER,
    transport_mode TEXT,
    free_text TEXT,
    parsed_criteria TEXT,       -- JSON
    results_count INTEGER,
    source TEXT,                 -- 'live' | 'seed' | 'paste'
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER
  );

  CREATE TABLE IF NOT EXISTS interactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    listing_id TEXT,             -- source-specific id or hash
    listing_title TEXT,
    listing_area TEXT,
    listing_price REAL,
    listing_url TEXT,
    action TEXT,                 -- 'view' | 'save' | 'unsave' | 'reject'
    match_score INTEGER,
    commute_min INTEGER,
    scam_verdict TEXT,
    search_id INTEGER,
    FOREIGN KEY (search_id) REFERENCES searches(id)
  );

  CREATE TABLE IF NOT EXISTS preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,         -- JSON
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    hit_count INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS listing_cache (
    cache_key TEXT PRIMARY KEY,  -- hash of search params
    listings_json TEXT NOT NULL, -- JSON array of gathered listings
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS briefs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    active INTEGER NOT NULL DEFAULT 1,
    json TEXT NOT NULL           -- {destination,budget,pax,transportMode,freeText,moveDate,nonNegotiables[]}
  );

  CREATE TABLE IF NOT EXISTS seen_listings (
    hash TEXT PRIMARY KEY,        -- md5(sourceUrl || title)
    source_url TEXT,
    title TEXT,
    first_seen TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen TEXT NOT NULL DEFAULT (datetime('now')),
    match_score INTEGER,
    alerted INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS discovered_sites (
    site_key TEXT PRIMARY KEY,   -- hostname (e.g. "www.example.com")
    label TEXT NOT NULL,         -- hostname, shown in Site logins
    first_seen TEXT NOT NULL DEFAULT (datetime('now')),
    reason TEXT                  -- why it was flagged (detectBlocked's reason string)
  );

  -- Structured-criteria similarity cache (layer ON TOP of the exact 30-min
  -- listing_cache, kept alongside it, not replacing it). One row per live
  -- gather; findSimilarCachedSearch() fuzzy-matches new searches against
  -- these rows by normalized area/budget/pax/mode/keywords, within a TTL.
  CREATE TABLE IF NOT EXISTS similarity_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    area_bucket TEXT,
    budget REAL,
    pax INTEGER,
    transport_mode TEXT,
    free_text TEXT,
    keywords TEXT,                -- JSON array of normalized keyword tokens
    listings_json TEXT NOT NULL,  -- JSON array of the listings gathered for this search
    results_count INTEGER
  );

  -- Per-listing (by sourceUrl) freshness, kept by the background sweep
  -- (lib/freshness.js) + seeded optimistically whenever a live gather
  -- succeeds (we just fetched the page, so we know it's fresh right then).
  CREATE TABLE IF NOT EXISTS listing_freshness (
    source_url TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'fresh',  -- 'fresh' | 'stale' | 'removed'
    http_status INTEGER,
    last_verified TEXT,           -- last time status was confirmed 'fresh'
    last_checked TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Per-LLM-call token usage, one row per callLLM/callLLMWithTools invocation made
  -- while serving a search (call_type: 'parse_expectations' | 'agentic_gather' |
  -- 'extract' | 'match'). searches.(prompt|completion|total)_tokens holds the
  -- per-search SUM for fast aggregate queries; this table is the richer per-call
  -- breakdown (which step costs the most).
  CREATE TABLE IF NOT EXISTS llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    search_id INTEGER,
    call_type TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (search_id) REFERENCES searches(id)
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    listing_hash TEXT,
    listing_title TEXT,
    listing_area TEXT,
    listing_price REAL,
    listing_url TEXT,
    match_score INTEGER,
    scam_verdict TEXT,
    reasons TEXT,                -- JSON array
    brief_id INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_searches_ts ON searches(ts);
  CREATE INDEX IF NOT EXISTS idx_interactions_ts ON interactions(ts);
  CREATE INDEX IF NOT EXISTS idx_interactions_listing ON interactions(listing_id);
  CREATE INDEX IF NOT EXISTS idx_listing_cache_expires ON listing_cache(expires_at);
  CREATE INDEX IF NOT EXISTS idx_briefs_active ON briefs(active);
  CREATE INDEX IF NOT EXISTS idx_seen_listings_last_seen ON seen_listings(last_seen);
  CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(ts);
  CREATE INDEX IF NOT EXISTS idx_similarity_cache_created ON similarity_cache(created_at);
  CREATE INDEX IF NOT EXISTS idx_similarity_cache_area ON similarity_cache(area_bucket);
  CREATE INDEX IF NOT EXISTS idx_listing_freshness_checked ON listing_freshness(last_checked);
  CREATE INDEX IF NOT EXISTS idx_llm_usage_search ON llm_usage(search_id);
  CREATE INDEX IF NOT EXISTS idx_llm_usage_ts ON llm_usage(ts);
`);

// Migration for DBs created before the token columns existed on `searches`.
const searchesCols = db.prepare(`PRAGMA table_info(searches)`).all().map(c => c.name);
for (const col of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
  if (!searchesCols.includes(col)) db.exec(`ALTER TABLE searches ADD COLUMN ${col} INTEGER`);
}

// ---------- prepared statements ----------
const stmt = {
  insertSearch: db.prepare(`INSERT INTO searches
    (destination, dest_lat, dest_lng, budget, pax, transport_mode, free_text, parsed_criteria, results_count, source, prompt_tokens, completion_tokens, total_tokens)
    VALUES (@destination, @dest_lat, @dest_lng, @budget, @pax, @transport_mode, @free_text, @parsed_criteria, @results_count, @source, @prompt_tokens, @completion_tokens, @total_tokens)`),
  getSearch: db.prepare('SELECT * FROM searches ORDER BY id DESC LIMIT 1'),
  insertInteraction: db.prepare(`INSERT INTO interactions
    (listing_id, listing_title, listing_area, listing_price, listing_url, action, match_score, commute_min, scam_verdict, search_id)
    VALUES (@listing_id, @listing_title, @listing_area, @listing_price, @listing_url, @action, @match_score, @commute_min, @scam_verdict, @search_id)`),
  upsertPreference: db.prepare(`INSERT INTO preferences (key, value, hit_count) VALUES (@key, @value, 1)
    ON CONFLICT(key) DO UPDATE SET value = @value, hit_count = hit_count + 1, updated_at = datetime('now')`),
  getPreference: db.prepare('SELECT * FROM preferences WHERE key = ?'),
  getAllPreferences: db.prepare('SELECT * FROM preferences ORDER BY hit_count DESC'),
  getCache: db.prepare('SELECT * FROM listing_cache WHERE cache_key = ? AND expires_at > datetime(\'now\')'),
  setCache: db.prepare(`INSERT OR REPLACE INTO listing_cache (cache_key, listings_json, expires_at)
    VALUES (@cache_key, @listings_json, @expires_at)`),
  cleanCache: db.prepare('DELETE FROM listing_cache WHERE expires_at < datetime(\'now\')'),
  recentSearches: db.prepare('SELECT * FROM searches ORDER BY id DESC LIMIT 20'),
  recentInteractions: db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 50'),
  savedListings: db.prepare(`SELECT * FROM interactions WHERE action = 'save' ORDER BY id DESC LIMIT 50`),
  searchStats: db.prepare('SELECT COUNT(*) as total_searches, COUNT(DISTINCT destination) as unique_dests FROM searches'),

  insertLlmUsage: db.prepare(`INSERT INTO llm_usage
    (search_id, call_type, prompt_tokens, completion_tokens, total_tokens)
    VALUES (@search_id, @call_type, @prompt_tokens, @completion_tokens, @total_tokens)`),
  tokenTotals: db.prepare(`SELECT
      COALESCE(SUM(total_tokens), 0) as total_tokens,
      COALESCE(SUM(prompt_tokens), 0) as prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) as completion_tokens,
      COALESCE(AVG(total_tokens), 0) as avg_tokens_per_search,
      COUNT(*) as searches_with_tokens
    FROM searches WHERE total_tokens IS NOT NULL AND total_tokens > 0`),
  tokensByDay: db.prepare(`SELECT date(ts) as day, SUM(total_tokens) as total_tokens, COUNT(*) as searches
    FROM searches WHERE total_tokens IS NOT NULL AND total_tokens > 0
    GROUP BY date(ts) ORDER BY day DESC LIMIT 30`),
  tokensByCallType: db.prepare(`SELECT call_type, SUM(total_tokens) as total_tokens, COUNT(*) as calls
    FROM llm_usage GROUP BY call_type ORDER BY total_tokens DESC`),

  deactivateBriefs: db.prepare(`UPDATE briefs SET active = 0, updated_at = datetime('now') WHERE active = 1`),
  insertBrief: db.prepare(`INSERT INTO briefs (active, json) VALUES (1, @json)`),
  getActiveBrief: db.prepare(`SELECT * FROM briefs WHERE active = 1 ORDER BY id DESC LIMIT 1`),

  isSeenListing: db.prepare(`SELECT 1 FROM seen_listings WHERE hash = ?`),
  insertSeenListing: db.prepare(`INSERT OR IGNORE INTO seen_listings
    (hash, source_url, title, match_score, alerted) VALUES (@hash, @source_url, @title, @match_score, @alerted)`),
  cleanOldSeenListings: db.prepare(`DELETE FROM seen_listings WHERE last_seen < datetime('now', '-30 days')`),

  insertAlert: db.prepare(`INSERT INTO alerts
    (listing_hash, listing_title, listing_area, listing_price, listing_url, match_score, scam_verdict, reasons, brief_id)
    VALUES (@listing_hash, @listing_title, @listing_area, @listing_price, @listing_url, @match_score, @scam_verdict, @reasons, @brief_id)`),
  recentAlerts: db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 50'),

  insertDiscoveredSite: db.prepare(`INSERT OR IGNORE INTO discovered_sites (site_key, label, reason) VALUES (@site_key, @label, @reason)`),
  listDiscoveredSites: db.prepare('SELECT * FROM discovered_sites ORDER BY first_seen DESC'),

  insertSimilarityCache: db.prepare(`INSERT INTO similarity_cache
    (area_bucket, budget, pax, transport_mode, free_text, keywords, listings_json, results_count)
    VALUES (@area_bucket, @budget, @pax, @transport_mode, @free_text, @keywords, @listings_json, @results_count)`),
  similarityCandidates: db.prepare(`SELECT * FROM similarity_cache WHERE created_at > ? ORDER BY id DESC LIMIT 200`),

  upsertFreshness: db.prepare(`INSERT INTO listing_freshness (source_url, status, http_status, last_verified, last_checked)
    VALUES (@source_url, @status, @http_status, @last_verified, datetime('now'))
    ON CONFLICT(source_url) DO UPDATE SET status = @status, http_status = @http_status,
      last_verified = COALESCE(@last_verified, last_verified), last_checked = datetime('now')`),
  freshnessForUrls: (urls) => {
    if (!urls.length) return [];
    const placeholders = urls.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM listing_freshness WHERE source_url IN (${placeholders})`).all(...urls);
  },
  staleFreshnessCandidates: db.prepare('SELECT source_url FROM listing_freshness ORDER BY last_checked ASC LIMIT ?'),
};

// ---------- API ----------
const preferences = {
  db,

  /** Log a search and return its rowid */
  logSearch(s) {
    const r = stmt.insertSearch.run({
      destination: s.destination || null,
      dest_lat: s.destLat || null,
      dest_lng: s.destLng || null,
      budget: s.budget || null,
      pax: s.pax || null,
      transport_mode: s.transportMode || null,
      free_text: s.freeText || null,
      parsed_criteria: JSON.stringify(s.parsedCriteria || {}),
      results_count: s.resultsCount || 0,
      source: s.source || 'live',
      prompt_tokens: s.promptTokens ?? null,
      completion_tokens: s.completionTokens ?? null,
      total_tokens: s.totalTokens ?? null
    });
    return r.lastInsertRowid;
  },

  /** Log one LLM call's token usage against a search, for the per-call breakdown. */
  logLlmUsage(searchId, callType, usage) {
    stmt.insertLlmUsage.run({
      search_id: searchId || null,
      call_type: callType,
      prompt_tokens: usage?.promptTokens || 0,
      completion_tokens: usage?.completionTokens || 0,
      total_tokens: usage?.totalTokens || 0
    });
  },

  /** Log a user interaction with a listing */
  logInteraction(i) {
    stmt.insertInteraction.run({
      listing_id: i.listingId || null,
      listing_title: i.listingTitle || null,
      listing_area: i.listingArea || null,
      listing_price: i.listingPrice || null,
      listing_url: i.listingUrl || null,
      action: i.action || 'view',
      match_score: i.matchScore || null,
      commute_min: i.commuteMin || null,
      scam_verdict: i.scamVerdict || null,
      search_id: i.searchId || null
    });
  },

  /** Record/update a preference signal */
  setPref(key, value) {
    stmt.upsertPreference.run({ key, value: JSON.stringify(value) });
  },

  /** Get a preference by key */
  getPref(key) {
    const row = stmt.getPreference.get(key);
    return row ? JSON.parse(row.value) : null;
  },

  /** Get all preferences (for collaborative filtering) */
  getAllPrefs() {
    return stmt.getAllPreferences.all().map(r => ({ key: r.key, value: JSON.parse(r.value), hits: r.hit_count, updatedAt: r.updated_at }));
  },

  /** Get listing cache (short-lived, 30 min TTL) */
  getCache(cacheKey) {
    stmt.cleanCache.run();
    const row = stmt.getCache.get(cacheKey);
    return row ? JSON.parse(row.listings_json) : null;
  },

  /** Set listing cache */
  setCache(cacheKey, listings, ttlMinutes = 30) {
    const expires = new Date(Date.now() + ttlMinutes * 60000).toISOString().replace('T', ' ').replace(/\.\d+Z?$/, '');
    stmt.setCache.run({ cache_key: cacheKey, listings_json: JSON.stringify(listings), expires_at: expires });
  },

  /** Recent search history */
  recentSearches() { return stmt.recentSearches.all(); },

  /** Recent interactions */
  recentInteractions() { return stmt.recentInteractions.all(); },

  /** Saved listings */
  savedListings() { return stmt.savedListings.all(); },

  /** Aggregate stats */
  stats() {
    const s = stmt.searchStats.get();
    const tokens = stmt.tokenTotals.get();
    return {
      ...s,
      totalInteractions: stmt.recentInteractions.all().length,
      tokenUsage: {
        totalTokens: tokens.total_tokens,
        promptTokens: tokens.prompt_tokens,
        completionTokens: tokens.completion_tokens,
        avgTokensPerSearch: Math.round(tokens.avg_tokens_per_search),
        searchesWithTokens: tokens.searches_with_tokens,
        byDay: stmt.tokensByDay.all().map(r => ({ day: r.day, totalTokens: r.total_tokens, searches: r.searches })),
        byCallType: stmt.tokensByCallType.all().map(r => ({ callType: r.call_type, totalTokens: r.total_tokens, calls: r.calls }))
      }
    };
  },

  /** Upsert the standing renting brief. Deactivates the previous active brief (kept for
   *  history) and inserts the new one as active — so there is always exactly one active brief. */
  upsertBrief(briefFields) {
    stmt.deactivateBriefs.run();
    stmt.insertBrief.run({ json: JSON.stringify(briefFields) });
    return this.getActiveBrief();
  },

  /** Get the currently active brief, or null if none */
  getActiveBrief() {
    const row = stmt.getActiveBrief.get();
    if (!row) return null;
    return { id: row.id, ...JSON.parse(row.json), active: row.active, createdAt: row.created_at, updatedAt: row.updated_at };
  },

  /** Has this listing hash already been evaluated? */
  isSeenListing(hash) {
    return !!stmt.isSeenListing.get(hash);
  },

  /** Record a listing as seen so it's never re-evaluated */
  markSeen({ hash, sourceUrl, title, matchScore, alerted }) {
    stmt.insertSeenListing.run({
      hash,
      source_url: sourceUrl || null,
      title: title || null,
      match_score: matchScore ?? null,
      alerted: alerted ? 1 : 0
    });
  },

  /** Delete seen_listings rows older than 30 days. Returns rows deleted. */
  cleanOldSeenListings() {
    return stmt.cleanOldSeenListings.run().changes;
  },

  /** Persist an alert row */
  insertAlert(a) {
    stmt.insertAlert.run({
      listing_hash: a.listingHash || null,
      listing_title: a.listingTitle || null,
      listing_area: a.listingArea || null,
      listing_price: a.listingPrice || null,
      listing_url: a.listingUrl || null,
      match_score: a.matchScore ?? null,
      scam_verdict: a.scamVerdict || null,
      reasons: JSON.stringify(a.reasons || []),
      brief_id: a.briefId || null
    });
  },

  /** Recent alerts, newest first */
  recentAlerts() {
    return stmt.recentAlerts.all().map(r => ({ ...r, reasons: r.reasons ? JSON.parse(r.reasons) : [] }));
  },

  /**
   * Record a site the agent hit and got blocked on that isn't one of the
   * pre-known KNOWN_SITES, so it can be surfaced in the Site logins modal for
   * the user to add cookies. Idempotent (INSERT OR IGNORE keyed on hostname) —
   * first_seen/reason are only set the first time a given site is discovered.
   */
  recordDiscoveredSite(siteKey, label, reason) {
    stmt.insertDiscoveredSite.run({ site_key: siteKey, label: label || siteKey, reason: reason || null });
  },

  /** All auto-discovered sites (hostname + first-seen reason), newest first */
  listDiscoveredSites() {
    return stmt.listDiscoveredSites.all().map(r => ({ siteKey: r.site_key, label: r.label, firstSeen: r.first_seen, reason: r.reason }));
  },

  /** Record a live gather's listings for future structured-criteria fuzzy matching. */
  setSimilarityCache({ areaBucket, budget, pax, transportMode, freeText, keywords, listings, resultsCount }) {
    stmt.insertSimilarityCache.run({
      area_bucket: areaBucket || null,
      budget: budget || null,
      pax: pax || null,
      transport_mode: transportMode || null,
      free_text: freeText || null,
      keywords: JSON.stringify(keywords || []),
      listings_json: JSON.stringify(listings || []),
      results_count: resultsCount ?? (listings ? listings.length : 0)
    });
  },

  /** Candidate similarity-cache rows created after `sinceIso`, newest first (capped at 200). */
  similarityCandidates(sinceIso) {
    return stmt.similarityCandidates.all(sinceIso);
  },

  /** Upsert a listing's freshness verdict (called by the freshness sweep + optimistically after a live gather). */
  upsertFreshness({ sourceUrl, status, httpStatus, verified }) {
    if (!sourceUrl) return;
    stmt.upsertFreshness.run({
      source_url: sourceUrl,
      status: status || 'fresh',
      http_status: httpStatus ?? null,
      last_verified: verified === false ? null : new Date().toISOString().replace('T', ' ').replace(/\.\d+Z?$/, '')
    });
  },

  /** Freshness rows for a batch of sourceUrls, as a Map(sourceUrl -> row). */
  getFreshnessMap(sourceUrls) {
    const urls = [...new Set((sourceUrls || []).filter(Boolean))];
    const rows = stmt.freshnessForUrls(urls);
    return new Map(rows.map(r => [r.source_url, r]));
  },

  /** URLs due for a freshness re-check, oldest-checked first (used by the sweep). */
  staleFreshnessCandidates(limit = 50) {
    return stmt.staleFreshnessCandidates.all(limit).map(r => r.source_url);
  }
};

module.exports = preferences;

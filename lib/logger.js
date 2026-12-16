/**
 * lib/logger.js — structured JSON-line logging for Compass.
 * Every API call, search, LLM invocation, commute computation, and scam check
 * is logged with timestamps and durations to logs/compass.log.
 * Also exposes an in-memory activity buffer for the real-time UI feed.
 */

const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'compass.log');

if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

// in-memory ring buffer for the live activity feed (last 200 events)
const ACTIVITY_BUFFER = [];
const ACTIVITY_MAX = 200;

// live subscribers (e.g. an SSE request) that want every entry as it's written,
// in addition to the polled activity buffer above.
const SUBSCRIBERS = new Set();

function write(entry) {
  const line = JSON.stringify(entry);
  // append to file (fire and forget)
  fs.appendFile(LOG_FILE, line + '\n', () => {});
  // push to activity buffer
  ACTIVITY_BUFFER.push(entry);
  if (ACTIVITY_BUFFER.length > ACTIVITY_MAX) ACTIVITY_BUFFER.shift();
  // notify live subscribers
  for (const fn of SUBSCRIBERS) {
    try { fn(entry); } catch { /* a bad subscriber shouldn't break logging */ }
  }
}

function log(level, category, message, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,           // info | warn | error
    category,        // search | llm | commute | scam | match | api | system
    message,
    ...meta
  };
  write(entry);
  // also console.log for server-side visibility (colorized lightly)
  const colors = { info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };
  const reset = '\x1b[0m';
  console.log(`${colors[level] || ''}[${entry.category}]${reset} ${message}`);
  return entry;
}

// Convenience helpers
const logger = {
  info: (cat, msg, meta) => log('info', cat, msg, meta),
  warn: (cat, msg, meta) => log('warn', cat, msg, meta),
  error: (cat, msg, meta) => log('error', cat, msg, meta),

  /** Timed wrapper: logs duration on completion. Returns the result. */
  timed: async (category, message, fn) => {
    const start = Date.now();
    log('info', category, `${message} …`, { startedAt: start });
    try {
      const result = await fn();
      const ms = Date.now() - start;
      log('info', category, `${message} ✓`, { ms, status: 'ok' });
      return result;
    } catch (e) {
      const ms = Date.now() - start;
      log('error', category, `${message} ✗ ${e.message}`, { ms, status: 'error', error: e.message });
      throw e;
    }
  },

  /** Get recent activity entries for the UI feed */
  activity: (since = 0, limit = 50) => {
    return ACTIVITY_BUFFER
      .filter(e => new Date(e.ts).getTime() > since)
      .slice(-limit);
  },

  /** Subscribe to every log entry as it's written (for SSE live-progress streaming).
   *  Returns an unsubscribe function. */
  onEntry: (fn) => {
    SUBSCRIBERS.add(fn);
    return () => SUBSCRIBERS.delete(fn);
  },

  /** Clear the log file (admin) */
  clear: () => {
    fs.writeFileSync(LOG_FILE, '');
    ACTIVITY_BUFFER.length = 0;
  }
};

module.exports = logger;

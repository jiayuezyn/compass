/**
 * lib/freshness.js — the real freshness check behind the similarity cache.
 *
 * The similarity cache (lib/search.js findSimilarCachedSearch) is fast but its
 * TTL is just a cheap proxy ("probably still fine within N hours"). This sweep
 * is the truth-check: periodically re-fetch a capped batch of listing
 * sourceUrls (oldest-checked first), run each site's isRemoved() detector, and
 * record fresh/stale/removed in listing_freshness. Together: cache hits stay
 * fast, and never silently serve a listing that's actually gone.
 *
 * No node-cron / no new deps — schedules itself with plain setTimeout
 * recursion, same pattern as lib/monitor.js's scheduleNext/startMonitor.
 */

const logger = require('./logger');
const prefs = require('./preferences');
const scrapers = require('./scrapers');

const SWEEP_INTERVAL_HOURS = Number(process.env.FRESHNESS_SWEEP_INTERVAL_HOURS) || 6;
const SWEEP_CAP = 50; // max sourceUrls re-fetched per sweep, so we never hammer a site

let timer = null;
let running = false;
let cycleInFlight = false;

const state = {
  lastSweep: null, // { startedAt, finishedAt, checked, fresh, stale, removed, error? }
  nextRunAt: null
};

async function checkOne(sourceUrl) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(sourceUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    const status = res.status;
    const html = status < 500 ? await res.text().catch(() => '') : '';
    clearTimeout(t);

    const removed = scrapers.isRemoved(html, status, sourceUrl);
    if (removed) {
      prefs.upsertFreshness({ sourceUrl, status: 'removed', httpStatus: status, verified: false });
      return 'removed';
    }
    if (status >= 200 && status < 300) {
      prefs.upsertFreshness({ sourceUrl, status: 'fresh', httpStatus: status });
      return 'fresh';
    }
    // Non-2xx but not a confirmed removal (e.g. blocked/rate-limited/transient
    // error) — ambiguous, don't claim it's gone, just mark unconfirmed.
    prefs.upsertFreshness({ sourceUrl, status: 'stale', httpStatus: status, verified: false });
    return 'stale';
  } catch (e) {
    clearTimeout(t);
    logger.warn('freshness', `Check failed for ${sourceUrl.slice(0, 70)}: ${e.message}`);
    prefs.upsertFreshness({ sourceUrl, status: 'stale', httpStatus: null, verified: false });
    return 'stale';
  }
}

async function runSweep() {
  if (cycleInFlight) {
    logger.info('freshness', 'skipped, previous sweep still running');
    return null;
  }
  cycleInFlight = true;
  const startedAt = new Date().toISOString();
  const summary = { startedAt, checked: 0, fresh: 0, stale: 0, removed: 0 };

  try {
    const candidates = prefs.staleFreshnessCandidates(SWEEP_CAP);
    for (const url of candidates) {
      const status = await checkOne(url);
      summary.checked++;
      summary[status] = (summary[status] || 0) + 1;
    }
    summary.finishedAt = new Date().toISOString();
    state.lastSweep = summary;
    logger.info('freshness',
      `sweep complete: checked ${summary.checked} → fresh ${summary.fresh}, stale ${summary.stale}, removed ${summary.removed}`);
    return summary;
  } catch (e) {
    summary.finishedAt = new Date().toISOString();
    summary.error = e.message;
    state.lastSweep = summary;
    logger.error('freshness', `Sweep failed: ${e.message}`);
    return summary;
  } finally {
    cycleInFlight = false;
  }
}

function clearScheduledTimer() {
  if (timer) { clearTimeout(timer); timer = null; }
}

function scheduleNext(delayMs) {
  clearScheduledTimer();
  state.nextRunAt = new Date(Date.now() + delayMs).toISOString();
  timer = setTimeout(async () => {
    await runSweep();
    if (running) scheduleNext(SWEEP_INTERVAL_HOURS * 3600000);
  }, delayMs);
  if (timer.unref) timer.unref();
}

/** Start the sweep loop. Returns sweepStatus(). */
function startSweep() {
  running = true;
  scheduleNext(0); // run the first sweep immediately, then every SWEEP_INTERVAL_HOURS
  logger.info('freshness', `Started (every ${SWEEP_INTERVAL_HOURS}h, cap ${SWEEP_CAP} URLs/sweep)`);
  return sweepStatus();
}

/** Stop the sweep loop. Returns sweepStatus(). */
function stopSweep() {
  running = false;
  clearScheduledTimer();
  state.nextRunAt = null;
  logger.info('freshness', 'Stopped');
  return sweepStatus();
}

/** Current sweep status. */
function sweepStatus() {
  return {
    running,
    nextRunAt: state.nextRunAt,
    intervalHours: SWEEP_INTERVAL_HOURS,
    cap: SWEEP_CAP,
    lastSweep: state.lastSweep || null
  };
}

/** Force one sweep immediately, independent of the schedule (for testing / manual trigger). */
async function runNow() {
  return runSweep();
}

module.exports = { startSweep, stopSweep, sweepStatus, runNow };

/**
 * lib/monitor.js — the proactive gather loop.
 *
 * Every MONITOR_INTERVAL_MIN minutes: load the active brief → gather listings
 * (same gatherListings() the on-demand /api/match uses) → dedup against
 * seen_listings → score + scam-check + commute via lib/evaluate.js (same path
 * /api/match uses) → alert on a match/scam via lib/alerts.js → remember the
 * listing so it's never re-evaluated.
 *
 * No node-cron / no new deps — schedules itself with plain setTimeout recursion.
 */

const crypto = require('crypto');
const logger = require('./logger');
const briefStore = require('./brief');
const { gatherListings } = require('./search');
const { ruleMatchScore, scamCheck, computeCommute, findNearbyStations, llmMatchOne } = require('./evaluate');
const { emitAlert } = require('./alerts');
const { LLM_API_KEY } = require('./llm');
const defaultPrefs = require('./preferences');

const DEFAULT_INTERVAL_MIN = Number(process.env.MONITOR_INTERVAL_MIN) || 30;
const ALERT_MATCH_THRESHOLD = Number(process.env.ALERT_MATCH_THRESHOLD) || 60;

let timer = null;
let running = false;
let cycleInFlight = false;

const state = {
  prefs: null,
  briefId: null,
  intervalMin: DEFAULT_INTERVAL_MIN,
  nextRunAt: null,
  lastCycle: null // { startedAt, finishedAt, gathered, dedupSkipped, scored, alerted, source, error? }
};

function hashListing(listing) {
  const key = listing.sourceUrl || listing.title || JSON.stringify(listing);
  return crypto.createHash('md5').update(key).digest('hex');
}

function briefToSearchParams(brief) {
  return { destination: brief.destination, budget: brief.budget, pax: brief.pax, freeText: brief.freeText };
}

function briefToCriteria(brief) {
  // The brief's nonNegotiables[] IS the structured "musts" list — no free-text
  // parsing needed, so this works identically with or without an LLM configured.
  return { pax: brief.pax || null, musts: brief.nonNegotiables || [] };
}

async function evaluateListing(listing, criteria) {
  const rule = ruleMatchScore(criteria, listing);
  let score = rule.score, reasons = rule.reasons;

  if (LLM_API_KEY && rule.blocks.length === 0) {
    try {
      const llm = await llmMatchOne(criteria, listing);
      if (llm && typeof llm.score === 'number') {
        score = Math.round((rule.score + llm.score) / 2);
        reasons = [...new Set([...(llm.reasons || []), ...rule.reasons])].slice(0, 8);
      }
    } catch (e) {
      logger.warn('monitor', `llmMatchOne failed, using rule score: ${e.message}`);
    }
  }

  const scam = scamCheck(listing);
  return { score, reasons, scam };
}

async function runCycle() {
  if (cycleInFlight) {
    logger.info('monitor', 'skipped, previous cycle still running');
    return null;
  }
  cycleInFlight = true;
  const prefs = state.prefs || defaultPrefs;
  const startedAt = new Date().toISOString();
  const summary = { startedAt, gathered: 0, dedupSkipped: 0, scored: 0, alerted: 0 };

  try {
    const cleaned = prefs.cleanOldSeenListings();
    if (cleaned) logger.info('monitor', `TTL cleanup: removed ${cleaned} seen_listings older than 30 days`);

    const brief = briefStore.getActive();
    if (!brief) {
      logger.warn('monitor', 'No active brief — stopping monitor');
      stopMonitor();
      return null;
    }
    state.briefId = brief.id;

    const { listings, source } = await gatherListings(briefToSearchParams(brief), prefs);
    summary.gathered = listings.length;
    summary.source = source;

    const criteria = briefToCriteria(brief);
    const transportMode = ['car', 'walk'].includes(brief.transportMode) ? brief.transportMode : 'transit';
    let destStations = [];
    if (transportMode === 'transit' && brief.destination) {
      try {
        destStations = await findNearbyStations(brief.destination.lat, brief.destination.lng, 1000);
      } catch (e) {
        logger.warn('monitor', `findNearbyStations failed: ${e.message}`);
      }
    }

    for (const listing of listings) {
      const hash = hashListing(listing);
      if (prefs.isSeenListing(hash)) {
        summary.dedupSkipped++;
        continue;
      }

      const { score, reasons, scam } = await evaluateListing(listing, criteria);
      summary.scored++;
      const scamFlagged = scam.verdict === 'likely_scam';

      let alerted = false;
      if (score >= ALERT_MATCH_THRESHOLD || scamFlagged) {
        let commute = null;
        if (brief.destination) {
          try { commute = await computeCommute(listing, brief.destination, destStations, transportMode); }
          catch (e) { logger.warn('monitor', `computeCommute failed: ${e.message}`); }
        }
        try {
          await emitAlert(listing, score, reasons, { hash, scam, commute, briefId: brief.id });
          alerted = true;
          summary.alerted++;
        } catch (e) {
          logger.warn('monitor', `emitAlert failed: ${e.message}`);
        }
      }

      prefs.markSeen({ hash, sourceUrl: listing.sourceUrl, title: listing.title, matchScore: score, alerted });
    }

    summary.finishedAt = new Date().toISOString();
    state.lastCycle = summary;
    logger.info('monitor',
      `cycle complete: gather → ${summary.gathered} listings → dedup skipped ${summary.dedupSkipped} → scored ${summary.scored} → alerted ${summary.alerted}`);
    return summary;
  } catch (e) {
    summary.finishedAt = new Date().toISOString();
    summary.error = e.message;
    state.lastCycle = summary;
    logger.error('monitor', `Cycle failed: ${e.message}`);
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
    await runCycle();
    if (running) scheduleNext(state.intervalMin * 60000);
  }, delayMs);
  if (timer.unref) timer.unref();
}

/** Start the monitor loop against the active brief. Returns monitorStatus(). */
function startMonitor(prefsModule) {
  const brief = briefStore.getActive();
  if (!brief) return { running: false, reason: 'no active brief' };

  state.prefs = prefsModule || defaultPrefs;
  state.intervalMin = Number(process.env.MONITOR_INTERVAL_MIN) || DEFAULT_INTERVAL_MIN;
  state.briefId = brief.id;
  running = true;
  scheduleNext(0); // run the first cycle immediately, then every intervalMin
  logger.info('monitor', `Started (brief ${brief.id}, every ${state.intervalMin} min)`);
  return monitorStatus();
}

/** Stop the monitor loop. Returns monitorStatus(). */
function stopMonitor() {
  running = false;
  clearScheduledTimer();
  state.nextRunAt = null;
  logger.info('monitor', 'Stopped');
  return monitorStatus();
}

/** Current monitor status. */
function monitorStatus() {
  if (!running) {
    const brief = briefStore.getActive();
    return { running: false, reason: brief ? 'stopped' : 'no active brief', lastCycle: state.lastCycle || null };
  }
  return {
    running: true,
    nextRunAt: state.nextRunAt,
    briefId: state.briefId,
    intervalMin: state.intervalMin,
    lastCycle: state.lastCycle || null
  };
}

/** Force one cycle immediately, independent of the schedule (for testing/manual trigger). */
async function runNow(prefsModule) {
  if (!briefStore.getActive()) return { running: false, reason: 'no active brief' };
  if (!state.prefs) state.prefs = prefsModule || defaultPrefs;
  return runCycle();
}

module.exports = { startMonitor, stopMonitor, monitorStatus, runNow };

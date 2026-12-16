/**
 * lib/alerts.js — alert sink for the proactive monitor (lib/monitor.js).
 *
 * Always: console.log + a row in the `alerts` table (via lib/preferences.js).
 * Optionally: POST to ALERT_WEBHOOK_URL and/or a Telegram bot message, if configured.
 * A failing sink must never crash the monitor loop — every sink is caught + logged.
 */

const logger = require('./logger');
const prefs = require('./preferences');

async function postWebhook(payload) {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!res.ok) logger.warn('alerts', `Webhook responded ${res.status}`);
  } finally {
    clearTimeout(t);
  }
}

async function postTelegram(text) {
  const token = process.env.ALERT_TELEGRAM_BOT_TOKEN;
  const chatId = process.env.ALERT_TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
      signal: controller.signal
    });
    if (!res.ok) logger.warn('alerts', `Telegram responded ${res.status}`);
  } finally {
    clearTimeout(t);
  }
}

/**
 * Emit an alert for a matching (or scam-flagged) listing.
 * @param {Object} listing - the gathered listing
 * @param {number} score - match score 0-100
 * @param {string[]} reasons - match reasons
 * @param {Object} extra - { hash, scam, commute, briefId }
 */
async function emitAlert(listing, score, reasons = [], extra = {}) {
  const { hash, scam, commute, briefId } = extra;
  const title = listing.title || listing.area || 'listing';
  const scamTag = scam?.verdict === 'likely_scam' ? ' — ⚠️ LIKELY SCAM' : '';

  console.log(`\n🔔 ALERT: ${title} — RM${listing.price ?? '?'} — match ${score}${scamTag}\n   ${listing.sourceUrl || '(no url)'}`);
  logger.info('alerts', `Alert: ${title} (score ${score})`, {
    listingUrl: listing.sourceUrl, score, scamVerdict: scam?.verdict
  });

  try {
    prefs.insertAlert({
      listingHash: hash || null,
      listingTitle: title,
      listingArea: listing.area || null,
      listingPrice: listing.price || null,
      listingUrl: listing.sourceUrl || null,
      matchScore: score,
      scamVerdict: scam?.verdict || null,
      reasons,
      briefId: briefId || null
    });
  } catch (e) {
    logger.warn('alerts', `Failed to persist alert: ${e.message}`);
  }

  try {
    await postWebhook({
      title, price: listing.price ?? null, area: listing.area || null, url: listing.sourceUrl || null,
      score, reasons, scam: scam?.verdict || null, commuteMin: commute?.totalMin ?? null
    });
  } catch (e) {
    logger.warn('alerts', `Webhook sink error: ${e.message}`);
  }

  try {
    const text = `🔔 <b>${title}</b>\nRM${listing.price ?? '?'} · match ${score}%${scamTag}` +
      (commute?.totalMin != null ? `\n🚆 ${commute.totalMin} min commute` : '') +
      (listing.sourceUrl ? `\n${listing.sourceUrl}` : '');
    await postTelegram(text);
  } catch (e) {
    logger.warn('alerts', `Telegram sink error: ${e.message}`);
  }
}

module.exports = { emitAlert };

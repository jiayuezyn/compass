/**
 * lib/brief.js — the agent's standing renting intent (persistent, not per-search).
 *
 * A brief is the thing the proactive monitor gathers against on a schedule:
 * { destination{name,lat,lng}, budget, pax, transportMode, freeText, moveDate?, nonNegotiables[] }
 *
 * `nonNegotiables` feeds ruleMatchScore's `musts` — a structured hard-requirement list
 * that doesn't need free-text parsing, so the monitor can score listings without an LLM.
 *
 * Storage lives in lib/preferences.js (SQLite `briefs` table). This module only
 * normalizes/validates input — one active brief at a time.
 */

const prefs = require('./preferences');

const TRANSPORT_MODES = ['transit', 'car', 'walk'];

function normalize(input) {
  const b = input || {};
  const d = b.destination || {};
  const destination = (d.lat != null && d.lng != null)
    ? { name: d.name || null, lat: Number(d.lat), lng: Number(d.lng) }
    : null;

  return {
    destination,
    budget: b.budget != null && b.budget !== '' ? Number(b.budget) : null,
    pax: b.pax != null && b.pax !== '' ? Number(b.pax) : null,
    transportMode: TRANSPORT_MODES.includes(b.transportMode) ? b.transportMode : 'transit',
    freeText: b.freeText || '',
    moveDate: b.moveDate || null,
    nonNegotiables: Array.isArray(b.nonNegotiables) ? b.nonNegotiables.filter(Boolean).slice(0, 20) : []
  };
}

/** Upsert the active brief. Throws if destination {lat,lng} is missing. */
function upsert(input) {
  const brief = normalize(input);
  if (!brief.destination) throw new Error('destination {lat,lng} required');
  return prefs.upsertBrief(brief);
}

/** Get the active brief, or null if none is set. */
function getActive() {
  return prefs.getActiveBrief();
}

module.exports = { upsert, getActive, normalize };

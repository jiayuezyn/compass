/**
 * Compass — app.js (v2: Tailwind UI, agent-as-brain, dark/light, activity log)
 */

// ===== state =====
const state = {
  map: null,
  destMarkers: [],
  centralAreaMarkers: [],
  routeLines: [],
  roomMarkers: [],
  results: [],
  criteria: null,
  destination: null,
  destinations: [],
  centralAreas: [],
  transportMode: 'transit', // 'transit' | 'car' | 'walk'
  areaLineType: 'area', // 'area' | 'line' — how to interpret #areaLineInput
  searchId: null,
  activityPoll: null,
  lastActivityTs: 0,
  cacheHit: false,
  cacheAgeMinutes: null,
  tokenUsage: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ===== theme =====
function initTheme() {
  const toggle = $('#themeToggle');
  const sun = $('#iconSun');
  const moon = $('#iconMoon');
  function update() {
    const dark = document.documentElement.classList.contains('dark');
    sun.classList.toggle('hidden', !dark);   // show sun when dark (click → light)
    moon.classList.toggle('hidden', dark);   // show moon when light (click → dark)
  }
  update();
  toggle.addEventListener('click', () => {
    const dark = document.documentElement.classList.toggle('dark');
    localStorage.setItem('compass-theme', dark ? 'dark' : 'light');
    update();
    // refresh map tiles for dark mode
    if (state.map) setTimeout(() => state.map.invalidateSize(), 100);
  });
}

// ===== activity log =====
function startActivityPoll() {
  if (state.activityPoll) clearInterval(state.activityPoll);
  state.activityPoll = setInterval(fetchActivity, 1500);
  fetchActivity();
}

function stopActivityPoll() {
  if (state.activityPoll) { clearInterval(state.activityPoll); state.activityPoll = null; }
}

async function fetchActivity() {
  try {
    const res = await fetch(`/api/activity?since=${state.lastActivityTs}`);
    const data = await res.json();
    if (data.events?.length) {
      const log = $('#activityLog');
      const wasScrolled = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
      for (const e of data.events) {
        const el = document.createElement('div');
        el.className = `log-entry ${e.level}`;
        const time = new Date(e.ts).toLocaleTimeString('en-US', { hour12: false });
        el.innerHTML = `<span class="text-slate-400">${time}</span> <span class="text-brand-500 dark:text-brand-400">[${e.category}]</span> <span>${escapeHtml(e.message)}</span>`;
        log.appendChild(el);
        state.lastActivityTs = Math.max(state.lastActivityTs, new Date(e.ts).getTime());
      }
      if (wasScrolled) log.scrollTop = log.scrollHeight;
      $('#activityDot')?.classList.remove('hidden');
    }
  } catch {}
}

// ===== destination(s) autocomplete =====
// Multiple destination rows are supported (2+ people, different offices — see
// computeCommuteMulti on the backend). Row 0 keeps the original single-destination
// behavior (optional, blank = let Compass discover convenient hubs); rows added via
// "+ Add another" are additional HARD destinations, every one independently scored.
let destRowSeq = 0;
const destRows = new Map(); // idx -> { resolved: {lat,lng,name} | null }

function destRowHtml(idx) {
  return `
    <div class="dest-row relative" data-idx="${idx}">
      <svg class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>
      </svg>
      <input type="text" autocomplete="off" class="dest-input w-full pl-9 ${idx > 0 ? 'pr-8' : 'pr-3'} py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700
        text-sm focus:ring-2 focus:ring-brand-500 focus:border-transparent outline-none transition-all"
        placeholder="${idx === 0 ? 'Leave blank to let Compass find convenient hubs' : `Destination ${idx + 1} (e.g. partner's office)`}">
      ${idx > 0 ? `<button type="button" class="remove-dest-btn absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-rose-500 text-base leading-none" aria-label="Remove destination">&times;</button>` : ''}
      <div class="dest-suggestions hidden absolute z-30 mt-1 w-full bg-white dark:bg-slate-800 rounded-xl shadow-lg border border-slate-200 dark:border-slate-700 max-h-60 overflow-y-auto"></div>
    </div>`;
}

function wireDestRow(rowEl) {
  const idx = Number(rowEl.dataset.idx);
  const input = rowEl.querySelector('.dest-input');
  const sugg = rowEl.querySelector('.dest-suggestions');
  let timer = null;

  input.addEventListener('input', () => {
    const row = destRows.get(idx);
    if (row) row.resolved = null; // typed again — stale until re-picked or re-geocoded at search time
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) { sugg.classList.add('hidden'); return; }
    timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/geocode', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ q })
        });
        if (!res.ok) return;
        const data = await res.json();
        const all = data.all || [data];
        if (!all.length) { sugg.classList.add('hidden'); return; }
        sugg.innerHTML = all.slice(0, 4).map((r, i) =>
          `<button data-i="${i}" class="w-full text-left px-3 py-2 text-sm hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg transition-colors">
            ${escapeHtml(r.display)}
          </button>`
        ).join('');
        sugg.classList.remove('hidden');
        sugg.querySelectorAll('button').forEach(btn => {
          btn.addEventListener('click', () => {
            const r = all[parseInt(btn.dataset.i)];
            const resolved = { lat: parseFloat(r.lat), lng: parseFloat(r.lng), name: r.display.split(',')[0] };
            destRows.get(idx).resolved = resolved;
            if (idx === 0) state.destination = resolved; // keep back-compat single-dest state in sync
            input.value = r.display.split(',').slice(0, 2).join(',');
            sugg.classList.add('hidden');
          });
        });
      } catch {}
    }, 400);
  });

  document.addEventListener('click', (e) => {
    if (!sugg.contains(e.target) && e.target !== input) sugg.classList.add('hidden');
  });

  const removeBtn = rowEl.querySelector('.remove-dest-btn');
  if (removeBtn) removeBtn.addEventListener('click', () => {
    destRows.delete(idx);
    rowEl.remove();
    updateMultiDestHint();
  });
}

function addDestRow() {
  const idx = destRowSeq++;
  destRows.set(idx, { resolved: null });
  $('#destinationsList').insertAdjacentHTML('beforeend', destRowHtml(idx));
  wireDestRow(document.querySelector(`.dest-row[data-idx="${idx}"]`));
  updateMultiDestHint();
}

function updateMultiDestHint() {
  $('#multiDestHint').classList.toggle('hidden', destRows.size < 2);
}

function initDestinations() {
  addDestRow(); // row 0 — the original optional single-destination field
  $('#addDestBtn').addEventListener('click', addDestRow);
}

// Resolves every non-empty destination row (geocoding any typed-but-unresolved text,
// same as the old single-destination flow) into { destination, destinations } for the
// search request — a single filled row sends the legacy singular `destination`, 2+
// send the plural `destinations` array (see computeCommuteMulti on the backend).
// Returns null and flashes a status message if any row's text can't be geocoded.
async function resolveDestinations() {
  const resolved = [];
  for (const [idx, row] of destRows) {
    const rowEl = document.querySelector(`.dest-row[data-idx="${idx}"]`);
    const input = rowEl?.querySelector('.dest-input');
    const q = input?.value.trim();
    if (!q) continue;
    if (row.resolved) { resolved.push(row.resolved); continue; }
    flashStatus(`Locating "${q}"…`);
    try {
      const res = await fetch('/api/geocode', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q })
      });
      if (!res.ok) { flashStatus(`Could not find "${q}"`); return null; }
      const data = await res.json();
      const dest = { lat: data.lat, lng: data.lng, name: data.display.split(',')[0] };
      row.resolved = dest;
      input.value = data.display.split(',').slice(0, 2).join(',');
      resolved.push(dest);
    } catch {
      flashStatus(`Could not find "${q}"`);
      return null;
    }
  }
  return {
    destination: resolved.length === 1 ? resolved[0] : null,
    destinations: resolved.length >= 2 ? resolved : null
  };
}

// ===== transport mode picker =====
function initTransportModePicker() {
  $$('#transportModePicker .transport-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.transportMode = btn.dataset.mode;
      $$('#transportModePicker .transport-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
    });
  });
}

// ===== area/line type picker (for the optional "Area or transit line" field) =====
function initAreaLineTypePicker() {
  $$('#areaLineTypePicker .transport-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.areaLineType = btn.dataset.type;
      $$('#areaLineTypePicker .transport-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
    });
  });
}

// ===== quick chips =====
function initChips() {
  $$('#quickChips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const text = chip.dataset.chip;
      const ta = $('#expectationsInput');
      const cur = ta.value.trim();
      ta.value = cur ? `${cur}, ${text}` : text;
      chip.classList.toggle('active');
      setTimeout(() => chip.classList.remove('active'), 1000);
    });
  });
}

// ===== SSE-over-fetch (EventSource can't POST a body, so we parse the stream by hand) =====
async function streamSSE(url, body, { onStep, onResult, onError } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
    body: JSON.stringify(body)
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message', data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      let parsed;
      try { parsed = JSON.parse(data); } catch { continue; }
      if (event === 'step') onStep?.(parsed);
      else if (event === 'result') onResult?.(parsed);
      else if (event === 'error') onError?.(parsed);
    }
  }
}

// ===== live search-progress panel =====
const STEP_ICON = { search: '🔎', llm: '🧠', match: '🧭', commute: '🚆', scam: '🛡️' };

function showProgressPanel() {
  $('#progressSteps').innerHTML = '';
  $('#progressPanel').classList.remove('hidden');
  $('#authBanner').classList.add('hidden');
}

function appendProgressStep(step) {
  const panel = $('#progressSteps');
  const el = document.createElement('div');
  el.className = `progress-step${step.level === 'warn' ? ' warn' : ''}`;
  const icon = STEP_ICON[step.category] || '•';
  el.textContent = `${icon} ${step.message}`;
  panel.appendChild(el);
  panel.scrollTop = panel.scrollHeight;
}

function hideProgressPanel() {
  $('#progressPanel').classList.add('hidden');
}

function initProgressPanel() {
  $('#progressCloseBtn').addEventListener('click', hideProgressPanel);
}

// ===== auth-needed banner (a site scrape hit a login/bot wall) =====
function handleAuthPrompts(prompts) {
  if (!prompts || !prompts.length) { $('#authBanner').classList.add('hidden'); return; }
  const lines = prompts.map(p => {
    const name = SITE_LABELS[p.site] || p.site;
    if (p.kind === 'expired') return `${name} cookie expired — re-visit in your browser, re-add cookie + UA in Site logins.`;
    return `${name} needs login — add cookies in Site logins to see its listings.`;
  });
  $('#authBannerText').textContent = lines.join(' ');
  $('#authBanner').classList.remove('hidden');
  $('#siteLoginsDot').classList.remove('hidden');
}

function initAuthBanner() {
  $('#authBannerOpenBtn').addEventListener('click', openSiteLogins);
  $('#authBannerCloseBtn').addEventListener('click', () => $('#authBanner').classList.add('hidden'));
}

// ===== far-destination banner (all results too far — suggest nearby transit-connected areas) =====
function handleRecommendedAreas(areas) {
  if (!areas || !areas.length) { $('#farBanner').classList.add('hidden'); return; }
  $('#farBannerChips').innerHTML = areas.map(a => `
    <button class="far-area-chip px-2.5 py-1 text-xs rounded-full bg-white dark:bg-slate-800 border border-sky-200 dark:border-sky-700 text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/40 transition-colors"
      data-area="${escapeHtml(a.name)}">${escapeHtml(a.name)} · ~${a.estMinutesFromDest}min</button>
  `).join('');
  $('#farBannerChips').querySelectorAll('.far-area-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      state.areaLineType = 'area';
      $$('#areaLineTypePicker .transport-mode-btn').forEach(b => b.classList.toggle('active', b.dataset.type === 'area'));
      $('#areaLineInput').value = chip.dataset.area;
      $('#farBanner').classList.add('hidden');
      doSearch();
    });
  });
  $('#farBanner').classList.remove('hidden');
}

function initFarBanner() {
  $('#farBannerCloseBtn').addEventListener('click', () => $('#farBanner').classList.add('hidden'));
}

// Multi-destination central-area suggestions (from the real GTFS graph — see
// gtfs.recommendCentralAreas — independent of whatever the scrapers turned up).
// Clicking a chip pans the map to that marker rather than re-searching, since these
// are "look here" suggestions within the CURRENT multi-destination context, not a
// replacement single-area search (that would drop the second destination).
function handleCentralAreas(areas) {
  if (!areas || !areas.length) { $('#centralAreasBanner').classList.add('hidden'); return; }
  $('#centralAreasChips').innerHTML = areas.map((a, i) => `
    <button class="central-area-chip px-2.5 py-1 text-xs rounded-full bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/40 transition-colors"
      data-idx="${i}">${escapeHtml(a.name)} · worst-case ${a.combinedMin}min</button>
  `).join('');
  $('#centralAreasChips').querySelectorAll('.central-area-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const a = areas[parseInt(chip.dataset.idx)];
      const marker = state.centralAreaMarkers?.[parseInt(chip.dataset.idx)];
      if (marker && state.map) { state.map.setView([a.lat, a.lng], 15); marker.openPopup(); }
    });
  });
  $('#centralAreasBanner').classList.remove('hidden');
}

function initCentralAreasBanner() {
  $('#centralAreasCloseBtn').addEventListener('click', () => $('#centralAreasBanner').classList.add('hidden'));
}

// ===== AI key (BYOK): visitor's own Gemini/Groq key, kept in this browser only =====
const AI_KEY_STORE = 'compass.byok';
function loadAiKey() {
  try { return JSON.parse(localStorage.getItem(AI_KEY_STORE) || 'null'); } catch { return null; }
}
// Attach the key to same-origin /api/ calls only — never to third-party requests.
const _fetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  const byok = loadAiKey();
  if (byok && byok.key && new URL(url, location.href).origin === location.origin && new URL(url, location.href).pathname.startsWith('/api/')) {
    const headers = new Headers(init.headers || {});
    headers.set('X-LLM-Provider', byok.provider);
    headers.set('X-LLM-Key', byok.key);
    if (byok.model) headers.set('X-LLM-Model', byok.model);
    init = { ...init, headers };
  }
  return _fetch(input, init);
};

function initAiKey() {
  const modal = $('#aiKeyModal');
  const close = () => modal.classList.add('hidden');
  const refreshDot = () => $('#aiKeyDot').classList.toggle('hidden', !loadAiKey());
  const defaults = { gemini: 'gemini-2.5-flash', groq: 'llama-3.3-70b-versatile' };
  const setPlaceholder = () => { $('#aiKeyModel').placeholder = defaults[$('#aiKeyProvider').value]; };
  $('#aiKeyBtn').addEventListener('click', () => {
    const k = loadAiKey();
    $('#aiKeyProvider').value = k?.provider || 'gemini';
    $('#aiKeyInput').value = '';
    $('#aiKeyInput').placeholder = k ? 'Saved. Paste a new key to replace it' : 'Paste your key';
    $('#aiKeyModel').value = k?.model || '';
    $('#aiKeyStatus').textContent = k ? `Using your ${k.provider} key.` : 'No key saved. Searches use the basic (no-AI) mode unless the server has its own key.';
    setPlaceholder();
    modal.classList.remove('hidden');
  });
  $('#aiKeyProvider').addEventListener('change', setPlaceholder);
  $('#aiKeyClose').addEventListener('click', close);
  $('#aiKeyBackdrop').addEventListener('click', close);
  $('#aiKeySave').addEventListener('click', () => {
    const prev = loadAiKey();
    const key = $('#aiKeyInput').value.trim() || (prev && prev.provider === $('#aiKeyProvider').value ? prev.key : '');
    if (!key) { $('#aiKeyStatus').textContent = 'Paste a key first.'; return; }
    try {
      localStorage.setItem(AI_KEY_STORE, JSON.stringify({ provider: $('#aiKeyProvider').value, key, model: $('#aiKeyModel').value.trim() }));
    } catch { $('#aiKeyStatus').textContent = 'This browser blocks storage, so the key cannot be saved.'; return; }
    refreshDot(); close();
  });
  $('#aiKeyClear').addEventListener('click', () => {
    try { localStorage.removeItem(AI_KEY_STORE); } catch {}
    refreshDot(); close();
  });
  refreshDot();
}

// ===== site logins (per-site cookies for auth-aware scraping) =====
const SITE_LABELS = {
  iproperty: 'iProperty.com.my', propertyguru: 'PropertyGuru.com.my',
  carousell: 'Carousell', edgeprop: 'EdgeProp.my', mudah: 'Mudah.my', facebook: 'Facebook Marketplace',
  roomgrabs: 'RoomGrabs.com', speedhome: 'Speedhome.com', rentola: 'Rentola.com.my', ibilik: 'iBilik.com'
};

function initSiteLogins() {
  $('#siteLoginsBtn').addEventListener('click', openSiteLogins);
  $('#siteLoginsClose').addEventListener('click', () => $('#siteLoginsModal').classList.add('hidden'));
  $('#siteLoginsBackdrop').addEventListener('click', () => $('#siteLoginsModal').classList.add('hidden'));
  checkForExpiredCookies();
}

// Proactive check on load — surface the header dot for a stale cookie even if the
// user hasn't run a search yet this session (a search-triggered block is the other
// way this dot lights up; see handleAuthPrompts).
async function checkForExpiredCookies() {
  try {
    const res = await fetch('/api/credentials');
    const data = await res.json();
    if (data.sites?.some(s => s.hasCookie && s.possiblyExpired)) {
      $('#siteLoginsDot').classList.remove('hidden');
    }
  } catch { /* best-effort — not worth surfacing a failure for this */ }
}

async function openSiteLogins() {
  $('#siteLoginsModal').classList.remove('hidden');
  const list = $('#siteLoginsList');
  list.innerHTML = `<div class="text-sm text-slate-400 py-4 text-center">Loading…</div>`;
  try {
    const res = await fetch('/api/credentials');
    const data = await res.json();
    list.innerHTML = data.sites.map(siteLoginRowHtml).join('');
    data.sites.forEach(wireSiteLoginRow);
  } catch (e) {
    list.innerHTML = `<div class="text-sm text-rose-500 py-4 text-center">Could not load: ${escapeHtml(e.message)}</div>`;
  }
}

function siteLoginRowHtml(s) {
  return `
    <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-700" data-site="${s.site}">
      <div class="flex items-center justify-between mb-1.5">
        <span class="text-sm font-medium">${escapeHtml(s.label)}</span>
        <span class="text-[10px] px-1.5 py-0.5 rounded-full ${
          s.hasCookie && s.possiblyExpired ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
          : s.hasCookie ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
          : 'bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500'
        }">
          ${s.hasCookie && s.possiblyExpired ? '⚠ may be expired' : s.hasCookie ? '✓ saved' : 'not set'}
        </span>
      </div>
      ${s.hasCookie && s.possiblyExpired ? `<p class="text-[11px] text-amber-600 dark:text-amber-400 mb-1.5">A recent fetch using this cookie still got blocked — it's likely gone stale. Re-visit the site in your browser and re-add the cookie + UA below.</p>` : ''}
      ${s.note ? `<p class="text-[11px] text-slate-400 mb-1.5">${escapeHtml(s.note)}</p>` : ''}
      <div class="flex gap-2 mb-1.5">
        <button class="login-handoff-btn flex-1 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium transition-colors">Log in via browser</button>
        <button class="capture-cookies-btn hidden flex-1 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium transition-colors">Capture cookies</button>
      </div>
      <p class="handoff-status text-[11px] text-slate-400 mb-1.5 hidden"></p>
      <textarea class="cookie-input w-full px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-mono resize-none focus:ring-2 focus:ring-brand-500 outline-none" rows="2" placeholder="…or paste the Cookie header value here"></textarea>
      <div class="flex gap-1.5 mt-1.5">
        <input type="text" class="ua-input flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-mono outline-none focus:ring-2 focus:ring-brand-500" placeholder="Your browser's User-Agent" value="${escapeHtml(s.ua || '')}">
        <button class="use-my-ua-btn px-2 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] font-medium whitespace-nowrap transition-colors">Use my browser UA</button>
      </div>
      <div class="flex gap-2 mt-1.5">
        <button class="save-cookie-btn flex-1 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs font-medium transition-colors">Save</button>
        ${s.hasCookie ? `<button class="clear-cookie-btn px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium transition-colors">Clear</button>` : ''}
      </div>
    </div>`;
}

// After "Log in via browser" opens the headed window, the backend auto-saves
// cookies the moment the user closes it (see login-handoff's disconnect handler) —
// poll here so the modal flips to "✓ saved" on its own instead of the user having
// to reopen it manually to see whether their close-the-window login worked.
async function pollForAutoCapturedCookies(site, showStatus) {
  const deadline = Date.now() + 10 * 60 * 1000; // matches server's LOGIN_HANDOFF_TIMEOUT_MS
  const tick = async () => {
    if (!$('#siteLoginsModal') || $('#siteLoginsModal').classList.contains('hidden')) return; // modal closed — stop
    if (Date.now() > deadline) return;
    try {
      const res = await fetch('/api/credentials');
      const data = await res.json();
      const match = data.sites?.find(x => x.site === site);
      if (match?.hasCookie) { openSiteLogins(); return; } // refresh list — row now shows "✓ saved"
    } catch { /* best-effort — try again next tick */ }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
}

function wireSiteLoginRow(s) {
  const row = document.querySelector(`#siteLoginsList [data-site="${CSS.escape(s.site)}"]`);
  if (!row) return;
  row.querySelector('.use-my-ua-btn').addEventListener('click', () => {
    row.querySelector('.ua-input').value = navigator.userAgent;
  });

  const statusEl = row.querySelector('.handoff-status');
  const showStatus = (text) => { statusEl.textContent = text; statusEl.classList.remove('hidden'); };

  row.querySelector('.login-handoff-btn').addEventListener('click', async () => {
    const btn = row.querySelector('.login-handoff-btn');
    btn.disabled = true;
    btn.textContent = 'Opening…';
    try {
      const res = await fetch(`/api/credentials/${encodeURIComponent(s.site)}/login-handoff`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        showStatus(data.error || 'Could not open a login window.');
        btn.disabled = false;
        btn.textContent = 'Log in via browser';
        return;
      }
      if (data.fallback) {
        // No display / Playwright unavailable — graceful fallback to the paste flow already below.
        showStatus(data.reason);
        btn.disabled = false;
        btn.textContent = 'Log in via browser';
        return;
      }
      showStatus('Browser window opened — log in normally, then just close the window (cookies save automatically). Or click "Capture cookies" without closing it.');
      btn.textContent = 'Log in via browser';
      btn.disabled = false;
      row.querySelector('.capture-cookies-btn').classList.remove('hidden');
      pollForAutoCapturedCookies(s.site, showStatus);
    } catch (e) {
      showStatus(`Could not open login window: ${e.message}`);
      btn.disabled = false;
      btn.textContent = 'Log in via browser';
    }
  });

  row.querySelector('.capture-cookies-btn').addEventListener('click', async () => {
    const btn = row.querySelector('.capture-cookies-btn');
    btn.disabled = true;
    btn.textContent = 'Capturing…';
    try {
      const res = await fetch(`/api/credentials/${encodeURIComponent(s.site)}/login-handoff/capture`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        showStatus(data.error || 'Capture failed — make sure you finished logging in first.');
        btn.disabled = false;
        btn.textContent = 'Capture cookies';
        return;
      }
      openSiteLogins(); // refresh the list (shows "✓ saved" with cookie + UA now filled in)
    } catch (e) {
      showStatus(`Capture failed: ${e.message}`);
      btn.disabled = false;
      btn.textContent = 'Capture cookies';
    }
  });
  row.querySelector('.save-cookie-btn').addEventListener('click', async () => {
    const input = row.querySelector('.cookie-input');
    const cookie = input.value.trim();
    const ua = row.querySelector('.ua-input').value.trim();
    if (!cookie) return;
    const btn = row.querySelector('.save-cookie-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await fetch('/api/credentials', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: s.site, cookie, ua })
      });
      openSiteLogins(); // refresh the list (shows "✓ saved" + reveals Clear)
    } catch {
      btn.disabled = false;
      btn.textContent = 'Save';
    }
  });
  const clearBtn = row.querySelector('.clear-cookie-btn');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    await fetch(`/api/credentials/${encodeURIComponent(s.site)}`, { method: 'DELETE' });
    openSiteLogins();
  });
}

// ===== search =====
async function doSearch() {
  // Destination is optional — leave it blank and Compass discovers convenient places
  // (transit interchanges first) via OpenStreetMap instead of requiring a hard target.
  // 2+ filled rows become a hard `destinations` array (every one independently scored —
  // see computeCommuteMulti on the backend) instead of the legacy singular `destination`.
  const resolvedDest = await resolveDestinations();
  if (!resolvedDest) return; // a row's text couldn't be geocoded — resolveDestinations already flashed why
  const { destination: dest, destinations } = resolvedDest;
  state.destination = dest;
  state.destinations = destinations || (dest ? [dest] : []);

  const areaLineQ = $('#areaLineInput').value.trim();
  const area = areaLineQ && state.areaLineType === 'area' ? areaLineQ : null;
  const line = areaLineQ && state.areaLineType === 'line' ? areaLineQ : null;

  const budget = $('#budgetInput').value || null;
  const pax = $('#paxInput').value || null;
  const freeText = $('#expectationsInput').value.trim();

  const btn = $('#searchBtn');
  btn.disabled = true;
  btn.innerHTML = `<svg class="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg><span>Searching…</span>`;
  $('#searchStatus').textContent = 'Agent is gathering rooms…';
  startActivityPoll();
  showProgressPanel();

  try {
    let data = null;
    await streamSSE('/api/match',
      { destination: dest, destinations, area, line, budget, pax, freeText, transportMode: state.transportMode },
      {
        onStep: appendProgressStep,
        onResult: (payload) => { data = payload; },
        onError: (err) => { throw new Error(err.error || 'Search failed'); }
      }
    );
    if (!data) throw new Error('No result received from search');

    state.results = data.results || [];
    state.criteria = data.criteria;
    state.searchId = data.searchId;
    state.source = data.source;
    state.cacheHit = !!data.cacheHit;
    state.cacheAgeMinutes = data.cacheAgeMinutes ?? null;
    state.tokenUsage = data.tokenUsage || null;
    state.centralAreas = data.centralAreas || [];

    $('#sourceBadge').textContent = data.cacheHit
      ? `⚡ from cache — verified fresh ${data.cacheAgeMinutes}min ago`
      : sourceLabel(data.source);
    const tokenBadge = $('#tokenBadge');
    if (state.tokenUsage?.totalTokens) {
      tokenBadge.textContent = `💰 ${state.tokenUsage.totalTokens.toLocaleString()} tokens`;
      tokenBadge.classList.remove('hidden');
    } else {
      tokenBadge.classList.add('hidden');
    }
    $('#resultsCount').textContent = state.results.length;
    $('#emptyState').classList.add('hidden');
    $('#resultsSection').classList.remove('hidden');
    renderResults();
    renderMap();
    $('#searchStatus').textContent = `${state.results.length} rooms from ${data.source} source`;
    handleAuthPrompts(data.authPrompts);
    handleRecommendedAreas(data.recommendedAreas);
    handleCentralAreas(state.centralAreas);
    if (data.autoIncludedAreas?.length) {
      flashStatus(`Destination was far from where rooms cluster — auto-widened search to include ${data.autoIncludedAreas.map(a => a.name).join(', ')}`);
    }
    setTimeout(hideProgressPanel, 1500);
  } catch (e) {
    flashStatus(`Error: ${e.message}`);
    hideProgressPanel();
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg><span>Search Rooms</span>`;
  }
}

function sourceLabel(s) {
  return { live: '🌐 Live web', cache: '⚡ Cached', paste: '📋 Pasted' }[s] || s;
}

function flashStatus(msg) {
  $('#searchStatus').textContent = msg;
  setTimeout(() => { $('#searchStatus').textContent = ''; }, 4000);
}

// ===== render results list =====
function renderResults() {
  const list = $('#resultsList');
  if (!state.results.length) {
    list.innerHTML = `<div class="text-center text-sm text-slate-400 py-8">No rooms found. Try adjusting your budget or expectations.</div>`;
    return;
  }
  list.innerHTML = state.results.map((r, i) => resultCard(r, i)).join('');
  list.querySelectorAll('.result-card').forEach((card, i) => {
    card.addEventListener('click', () => openDetail(state.results[i]));
  });
}

const COMMUTE_ICON = { transit: '🚆', car: '🚗', walk: '🚶' };

function resultCard(r, i) {
  const l = r.listing;
  const score = r.matchScore;
  const scam = r.scam;
  const commute = r.commute?.totalMin;
  const commuteIcon = COMMUTE_ICON[r.commute?.mode] || '🚆';
  const scamBadge = scam?.verdict === 'likely_scam'
    ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">⚠ Scam</span>`
    : scam?.verdict === 'suspicious'
    ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">⚠ Check</span>`
    : '';
  const commuteBadge = commute
    ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-brand-100 text-brand-700 dark:bg-brand-900/40 dark:text-brand-300">${commuteIcon} ${commute}min</span>`
    : '';
  const llmBadge = r.llmUsed ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">AI</span>` : '';
  const sourceHost = sourceHostname(l.sourceUrl);
  const sourceChip = sourceHost
    ? `<a href="${escapeHtml(l.sourceUrl)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" class="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 text-brand-600 dark:bg-slate-800 dark:text-brand-400 hover:underline">${escapeHtml(sourceHost)} ↗</a>`
    : '';
  const cacheBadge = state.cacheHit
    ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">⚡ from cache — verified fresh ${state.cacheAgeMinutes}min ago</span>`
    : '';
  const isStale = l.freshnessStatus === 'stale';
  const scoreColor = score >= 70 ? 'text-emerald-600 dark:text-emerald-400' : score >= 40 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400';

  return `
    <div class="result-card bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 ${isStale ? 'opacity-60' : ''}" data-idx="${i}">
      <div class="flex items-start justify-between gap-2 mb-1.5">
        <h3 class="font-semibold text-sm leading-tight line-clamp-2 flex-1">${escapeHtml(l.title || l.area || 'Listing')}</h3>
        <span class="text-lg font-bold ${scoreColor} shrink-0">${score}</span>
      </div>
      <div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-2">
        <span class="font-medium text-slate-700 dark:text-slate-300">${l.price ? 'RM' + l.price : '—'}</span>
        <span>•</span>
        <span>${l.roomType || 'room'}</span>
        ${l.area ? `<span>•</span><span>${escapeHtml(l.area)}</span>` : ''}
      </div>
      ${isStale ? `<div class="text-[10px] text-amber-600 dark:text-amber-400 mb-1.5">⚠ listing may no longer be available</div>` : ''}
      <div class="flex flex-wrap gap-1.5">
        ${cacheBadge}
        ${commuteBadge}
        ${scamBadge}
        ${llmBadge}
        ${l.source === 'live' ? '<span class="px-1.5 py-0.5 text-[10px] rounded bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">🌐 Live</span>' : ''}
        ${l.fromSnippetOnly ? '<span class="px-1.5 py-0.5 text-[10px] rounded bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" title="The site blocked full access — this is search-result text only, no commute/map data">📝 Search result only</span>' : ''}
        ${sourceChip}
      </div>
    </div>`;
}

function sourceHostname(url) {
  if (!url) return null;
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

// ===== map =====
// Straight-line distance in km, purely for the interactive route-line label below —
// NOT used for any commute time (that always comes from the already-computed
// commute/perDestination data, real routed numbers, never re-derived from a straight line).
function straightLineKm(a, b) {
  return (haversineMeters(a.lat, a.lng, b.lat, b.lng) / 1000).toFixed(1);
}
function haversineMeters(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const dLat = (bLat - aLat) * Math.PI / 180, dLng = (bLng - aLng) * Math.PI / 180;
  const la1 = aLat * Math.PI / 180, la2 = bLat * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Clears any previously drawn route lines and draws one dashed line per destination
// from `point`, each labeled with the REAL computed time+distance for that leg
// (`perLegs`: [{lat,lng,minutes,km,label}]) — not a straight-line guess. This is the
// "interactive" part: click a room or central-area marker to see its commute to
// every destination at a glance instead of opening each popup one by one.
function drawRoutesFrom(point, perLegs) {
  state.routeLines.forEach(l => state.map.removeLayer(l));
  state.routeLines = [];
  perLegs.forEach((leg) => {
    const line = L.polyline([[point.lat, point.lng], [leg.lat, leg.lng]], {
      color: '#f43f5e', weight: 2, opacity: 0.7, dashArray: '6,6'
    }).addTo(state.map);
    const mid = [(point.lat + leg.lat) / 2, (point.lng + leg.lng) / 2];
    const label = L.tooltip({ permanent: true, direction: 'center', className: 'compass-route-label' })
      .setLatLng(mid)
      .setContent(leg.label)
      .addTo(state.map);
    state.routeLines.push(line, label); // both tracked so the next click/redraw clears them
  });
}

// Builds the per-destination leg list for a result's commute data — real numbers only
// (`origin` is the listing/marker the lines are drawn FROM, only used for the
// straight-line-km fallback label when the commute data has no route distance).
function legsForCommute(commute, origin) {
  if (!commute) return [];
  if (Array.isArray(commute.perDestination) && commute.perDestination.length) {
    return commute.perDestination.map((c, i) => {
      const dest = state.destinations[i];
      if (!dest || typeof c.totalMin !== 'number') return null;
      const km = c.rail?.rideKm ?? c.distanceKm ?? straightLineKm(origin, dest);
      return { lat: dest.lat, lng: dest.lng, minutes: c.totalMin, label: `${c.destName || dest.name || `Dest ${i + 1}`}: ${c.totalMin}min · ${km}km` };
    }).filter(Boolean);
  }
  const dest = state.destinations[0];
  if (!dest || typeof commute.totalMin !== 'number') return [];
  const km = commute.rail?.rideKm ?? commute.distanceKm ?? straightLineKm(origin, dest);
  return [{ lat: dest.lat, lng: dest.lng, minutes: commute.totalMin, label: `${commute.totalMin}min · ${km}km` }];
}

function renderMap() {
  if (!state.map) {
    state.map = L.map('map', { zoomControl: true, attributionControl: true });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap'
    }).addTo(state.map);
    state.map.on('click', () => {
      state.routeLines.forEach(l => state.map.removeLayer(l));
      state.routeLines = [];
    });
  }

  // clear old layers
  state.roomMarkers.forEach(m => state.map.removeLayer(m));
  state.roomMarkers = [];
  state.destMarkers.forEach(m => state.map.removeLayer(m));
  state.destMarkers = [];
  state.centralAreaMarkers.forEach(m => state.map.removeLayer(m));
  state.centralAreaMarkers = [];
  state.routeLines.forEach(l => state.map.removeLayer(l));
  state.routeLines = [];

  const multiDest = state.destinations.length > 1;

  // destination marker(s) — numbered badges when 2+, the original small dot for 1
  state.destinations.forEach((d, i) => {
    const icon = multiDest
      ? L.divIcon({ className: '', html: `<div class="compass-marker compass-marker-dest-n">${i + 1}</div>`, iconSize: [28, 28] })
      : L.divIcon({ className: '', html: '<div class="compass-marker compass-marker-dest"></div>', iconSize: [18, 18] });
    const marker = L.marker([d.lat, d.lng], { icon })
      .addTo(state.map)
      .bindPopup(`<b>${multiDest ? `Destination ${i + 1}` : 'Destination'}</b><br>${escapeHtml(d.name || '')}`);
    state.destMarkers.push(marker);
  });

  // central-area suggestions (real GTFS graph, multi-dest only) — distinct star marker
  state.centralAreas.forEach((a, i) => {
    const icon = L.divIcon({ className: '', html: `<div class="compass-marker compass-marker-central">⭐</div>`, iconSize: [30, 30] });
    const breakdown = a.perDestinationMin.map((m, di) => `${state.destinations[di]?.name || `Dest ${di + 1}`}: ${m}min`).join('<br>');
    const marker = L.marker([a.lat, a.lng], { icon })
      .addTo(state.map)
      .bindPopup(`<b>⭐ ${escapeHtml(a.name)}</b><br>Worst-case: ${a.combinedMin}min<br>${breakdown}`);
    marker.on('click', () => drawRoutesFrom(a, a.perDestinationMin.map((m, di) => {
      const dest = state.destinations[di];
      return dest ? { lat: dest.lat, lng: dest.lng, minutes: m, label: `${dest.name || `Dest ${di + 1}`}: ${m}min` } : null;
    }).filter(Boolean)));
    state.centralAreaMarkers.push(marker);
  });
  $('#legendCentral').classList.toggle('hidden', !state.centralAreas.length);
  $('#legendCentral').classList.toggle('flex', !!state.centralAreas.length);

  // room markers
  const points = [];
  state.results.forEach((r, i) => {
    const l = r.listing;
    if (!l.lat || !l.lng) return;
    points.push([l.lat, l.lng]);
    const scam = r.scam;
    const cls = scam?.verdict === 'likely_scam' ? 'compass-marker-scam' : 'compass-marker-room';
    const commute = r.commute?.totalMin;
    const commuteIcon = COMMUTE_ICON[r.commute?.mode] || '🚆';
    const label = commute ? `${commute}m` : '•';
    const icon = L.divIcon({ className: '', html: `<div class="compass-marker ${cls}">${label}</div>`, iconSize: [36, 36] });
    const perDestLines = multiDest && Array.isArray(r.commute?.perDestination)
      ? r.commute.perDestination.map((c, di) => `${escapeHtml(c.destName || state.destinations[di]?.name || `Dest ${di + 1}`)}: ${typeof c.totalMin === 'number' ? c.totalMin + 'min' : 'unreachable'}`).join('<br>')
      : (commute ? commuteIcon + ' ' + commute + 'min commute' : '');
    const m = L.marker([l.lat, l.lng], { icon })
      .addTo(state.map)
      .bindPopup(`<b>${escapeHtml(l.title || l.area || 'Room')}</b><br>RM${l.price || '?'} • ${l.roomType || 'room'}<br>${perDestLines}<br><a href="#" onclick="window._openDetail(${i});return false;">View details</a>`);
    m.on('click', () => {
      const legs = legsForCommute(r.commute, l);
      if (legs.length) drawRoutesFrom(l, legs);
    });
    state.roomMarkers.push(m);
  });

  // fit bounds
  state.destinations.forEach(d => points.push([d.lat, d.lng]));
  state.centralAreas.forEach(a => points.push([a.lat, a.lng]));
  if (points.length) {
    state.map.fitBounds(points, { padding: [50, 50], maxZoom: 14 });
  } else if (state.destination) {
    state.map.setView([state.destination.lat, state.destination.lng], 13);
  }
  setTimeout(() => state.map.invalidateSize(), 100);
}

window._openDetail = (i) => openDetail(state.results[i]);

// ===== detail modal =====
function openDetail(r) {
  if (!r) return;
  const l = r.listing;
  const c = r.commute;
  const scam = r.scam;
  const match = { score: r.matchScore, reasons: r.matchReasons };

  // log interaction
  fetch('/api/interact', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      listingId: l.id, listingTitle: l.title, listingArea: l.area,
      listingPrice: l.price, listingUrl: l.sourceUrl, action: 'view',
      matchScore: r.matchScore, commuteMin: c?.totalMin, scamVerdict: scam?.verdict
    })
  }).catch(() => {});

  const scamBox = scam && scam.verdict !== 'clean' ? `
    <div class="mt-4 p-3 rounded-xl ${scam.verdict === 'likely_scam' ? 'bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800' : 'bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800'}">
      <div class="flex items-center gap-2 mb-2">
        <span class="text-lg">${scam.verdict === 'likely_scam' ? '🚨' : '⚠️'}</span>
        <span class="font-semibold text-sm ${scam.verdict === 'likely_scam' ? 'text-rose-700 dark:text-rose-300' : 'text-amber-700 dark:text-amber-300'}">
          ${scam.verdict === 'likely_scam' ? 'Likely Scam' : 'Suspicious'} (risk: ${scam.riskScore}/100)
        </span>
      </div>
      <ul class="text-xs space-y-1 text-slate-600 dark:text-slate-300">
        ${scam.flags.map(f => `<li>• ${escapeHtml(f.message)}</li>`).join('')}
      </ul>
    </div>` : `
    <div class="mt-4 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800">
      <span class="text-sm font-medium text-emerald-700 dark:text-emerald-300">✓ No scam signals detected</span>
    </div>`;

  const commuteBox = c && !c.error ? (() => {
    if (c.mode === 'car') {
      return `
      <div class="mt-4 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
        <h4 class="font-semibold text-sm mb-2">🚗 Drive Commute: ${c.totalMin ? c.totalMin + ' min' : 'N/A'}</h4>
        <div class="text-xs text-slate-600 dark:text-slate-300">${c.distanceKm ? c.distanceKm + ' km by road' : 'Route unavailable'}</div>
      </div>`;
    }
    if (c.mode === 'walk') {
      return `
      <div class="mt-4 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
        <h4 class="font-semibold text-sm mb-2">🚶 Walk Commute: ${c.totalMin ? c.totalMin + ' min' : 'N/A'}</h4>
        <div class="text-xs text-slate-600 dark:text-slate-300">${c.distanceKm ? c.distanceKm + ' km on foot' : 'Route unavailable'}</div>
      </div>`;
    }
    const transferBadge = c.rail
      ? (c.rail.direct
        ? `<span class="px-1.5 py-0.5 text-[10px] rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">Direct · no transfer</span>`
        : `<span class="px-1.5 py-0.5 text-[10px] rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">${c.rail.transferCount} transfer</span>`)
      : '';
    return `
      <div class="mt-4 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
        <div class="flex items-center justify-between mb-2">
          <h4 class="font-semibold text-sm">🚆 Transit Commute: ${c.totalMin ? c.totalMin + ' min' : 'N/A'}</h4>
          ${transferBadge}
        </div>
        ${c.rail ? `<div class="text-xs space-y-0.5 text-slate-600 dark:text-slate-300">
          <div>🚶 Walk to ${c.originStations.find(s => s.name === c.rail.fromStation)?.name || c.originStations[0]?.name || 'station'}: ${c.walkToStation?.minutes ?? '?'}min</div>
          <div>🚆 ${c.rail.fromStation} → ${c.rail.toStation}: ${Math.round(c.rail.rideMin)}min${!c.rail.direct ? ' (+8min transfer)' : ''} · ${c.rail.rideKm} km ride</div>
          <div>🚶 Walk from ${c.destStations.find(s => s.name === c.rail.toStation)?.name || c.destStations[0]?.name || 'station'}: ${c.walkFromStation?.minutes ?? '?'}min · ${c.rail.walkKm} km walk total</div>
        </div>` : '<div class="text-xs text-slate-400">No rail route found between nearby stations.</div>'}
      </div>`;
  })() : '';

  const matchBox = `
    <div class="mt-4 p-3 rounded-xl bg-brand-50 dark:bg-brand-900/20 border border-brand-200 dark:border-brand-800">
      <div class="flex items-center justify-between mb-2">
        <h4 class="font-semibold text-sm">Match Score: ${match.score}/100</h4>
        ${r.llmUsed ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">AI-evaluated</span>' : ''}
      </div>
      ${match.reasons?.length ? `<ul class="text-xs space-y-0.5 text-slate-600 dark:text-slate-300">${match.reasons.map(r => `<li>• ${escapeHtml(r)}</li>`).join('')}</ul>` : '<p class="text-xs text-slate-400">No specific match reasons.</p>'}
    </div>`;

  const attrs = [];
  if (l.roomType) attrs.push(['Room type', l.roomType]);
  if (l.bathroom) attrs.push(['Bathroom', l.bathroom]);
  if (l.electric) attrs.push(['Electric', l.electric]);
  if (l.hasWindow != null) attrs.push(['Window', l.hasWindow ? 'Yes' : 'No']);
  if (l.ac != null) attrs.push(['Aircond', l.ac ? 'Yes' : 'No']);
  if (l.furnished != null) attrs.push(['Furnished', l.furnished ? 'Yes' : 'No']);
  if (l.parking != null) attrs.push(['Parking', l.parking ? 'Yes' : 'No']);
  if (l.pax) attrs.push(['Pax', l.pax]);

  const attrsBox = attrs.length ? `
    <div class="mt-4 grid grid-cols-2 gap-2">
      ${attrs.map(([k, v]) => `<div class="text-xs"><span class="text-slate-400">${k}</span><br><span class="font-medium">${escapeHtml(String(v))}</span></div>`).join('')}
    </div>` : '';

  $('#detailContent').innerHTML = `
    <div class="flex items-start justify-between mb-3">
      <div class="flex-1 pr-4">
        <h2 class="text-lg font-bold leading-tight">${escapeHtml(l.title || l.area || 'Listing')}</h2>
        ${l.area ? `<p class="text-sm text-slate-500 dark:text-slate-400">${escapeHtml(l.area)}</p>` : ''}
      </div>
      <button id="detailCloseBtn" class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0">
        <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>

    <div class="flex items-center gap-3 mb-3 flex-wrap">
      <span class="text-2xl font-bold text-brand-600 dark:text-brand-400">${l.price ? 'RM' + l.price : '—'}</span>
      <span class="text-xs text-slate-400">/month</span>
      ${l.source === 'live' ? '<span class="px-2 py-0.5 text-[10px] rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">🌐 Live</span>' : ''}
      ${l.source === 'paste' ? '<span class="px-2 py-0.5 text-[10px] rounded-full bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">Pasted</span>' : ''}
      ${l.fromSnippetOnly ? '<span class="px-2 py-0.5 text-[10px] rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">📝 Search result only — site blocked full access</span>' : ''}
      ${state.cacheHit ? `<span class="px-2 py-0.5 text-[10px] rounded-full bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">⚡ from cache — verified fresh ${state.cacheAgeMinutes}min ago</span>` : ''}
      ${state.tokenUsage?.totalTokens ? `<span class="px-2 py-0.5 text-[10px] rounded-full bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">💰 ${state.tokenUsage.totalTokens.toLocaleString()} tokens this search</span>` : ''}
    </div>

    ${l.sourceUrl ? `<a href="${escapeHtml(l.sourceUrl)}" target="_blank" rel="noopener" class="flex items-center justify-center gap-2 mb-3 py-3 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold transition-colors">
      <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/></svg>
      Open real listing${sourceHostname(l.sourceUrl) ? ` on ${escapeHtml(sourceHostname(l.sourceUrl))}` : ''}
    </a>` : ''}

    ${l.freshnessStatus === 'stale' ? `<div class="mb-3 p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300">⚠ This listing may no longer be available — not re-verified recently.</div>` : ''}

    ${l.description ? `<p class="text-sm text-slate-600 dark:text-slate-300 leading-relaxed mb-3">${escapeHtml(l.description)}</p>` : ''}

    ${attrsBox}
    ${matchBox}
    ${commuteBox}
    ${scamBox}

    ${l.sourceUrl ? `<a href="${escapeHtml(l.sourceUrl)}" target="_blank" rel="noopener" class="block mt-4 text-center py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-sm font-medium transition-colors text-brand-700 dark:text-brand-400">View original listing${sourceHostname(l.sourceUrl) ? ` on ${escapeHtml(sourceHostname(l.sourceUrl))}` : ''} ↗</a>` : ''}

    <div class="flex gap-2 mt-2">
      <button id="saveBtn" class="flex-1 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-medium transition-colors">Save Room</button>
      <button id="rejectBtn" class="flex-1 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-sm font-medium transition-colors">Not interested</button>
    </div>
  `;

  $('#detailModal').classList.remove('hidden');
  $('#detailCloseBtn').addEventListener('click', closeDetail);
  $('#detailBackdrop').onclick = closeDetail;
  $('#saveBtn').addEventListener('click', () => logInteraction(r, 'save'));
  $('#rejectBtn').addEventListener('click', () => logInteraction(r, 'reject'));
}

function closeDetail() {
  $('#detailModal').classList.add('hidden');
}

function logInteraction(r, action) {
  const l = r.listing;
  fetch('/api/interact', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      listingId: l.id, listingTitle: l.title, listingArea: l.area,
      listingPrice: l.price, listingUrl: l.sourceUrl, action,
      matchScore: r.matchScore, commuteMin: r.commute?.totalMin, scamVerdict: r.scam?.verdict
    })
  }).then(() => {
    const btn = action === 'save' ? $('#saveBtn') : $('#rejectBtn');
    if (btn) { btn.textContent = action === 'save' ? '✓ Saved' : '✓ Rejected'; btn.disabled = true; }
  }).catch(() => {});
}

// ===== paste a listing =====
function initPaste() {
  $('#pasteBtn').addEventListener('click', () => $('#pasteModal').classList.remove('hidden'));
  $('#pasteClose').addEventListener('click', () => $('#pasteModal').classList.add('hidden'));
  $('#pasteBackdrop').addEventListener('click', () => $('#pasteModal').classList.add('hidden'));

  $('#pasteEvalBtn').addEventListener('click', async () => {
    const text = $('#pasteInput').value.trim();
    if (!text) return;
    const btn = $('#pasteEvalBtn');
    btn.disabled = true;
    btn.textContent = 'Evaluating…';
    startActivityPoll();
    try {
      const body = { text };
      if (state.destination) body.destination = state.destination;
      if (state.criteria) body.criteria = state.criteria;
      const res = await fetch('/api/paste-listing', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.authPrompt) {
          $('#pasteModal').classList.add('hidden');
          handleAuthPrompts([data.authPrompt]);
          return;
        }
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      $('#pasteModal').classList.add('hidden');
      // show as a single result
      state.results = [{
        listing: data.listing,
        matchScore: data.match?.score || 0,
        matchReasons: data.match?.reasons || [],
        meets: data.match?.meets !== false,
        llmUsed: false,
        commute: data.commute,
        scam: data.scam
      }];
      state.source = 'paste';
      $('#sourceBadge').textContent = sourceLabel('paste');
      $('#resultsCount').textContent = '1';
      $('#emptyState').classList.add('hidden');
      $('#resultsSection').classList.remove('hidden');
      renderResults();
      renderMap();
      openDetail(state.results[0]);
    } catch (e) {
      alert(`Error: ${e.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Evaluate Listing';
    }
  });
}

// ===== activity drawer =====
function initActivityDrawer() {
  $('#activityToggle').addEventListener('click', () => {
    $('#activityDrawer').classList.remove('hidden');
    $('#activityDot').classList.add('hidden');
  });
  $('#activityClose').addEventListener('click', () => $('#activityDrawer').classList.add('hidden'));
  $('#activityBackdrop').addEventListener('click', () => $('#activityDrawer').classList.add('hidden'));
}

// ===== utils =====
function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ===== init =====
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initDestinations();
  initTransportModePicker();
  initAreaLineTypePicker();
  initChips();
  initPaste();
  initActivityDrawer();
  initProgressPanel();
  initAuthBanner();
  initFarBanner();
  initCentralAreasBanner();
  initSiteLogins();
  initAiKey();
  $('#searchBtn').addEventListener('click', doSearch);
  $('#expectationsInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) doSearch(); });
});

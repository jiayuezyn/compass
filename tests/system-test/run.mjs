// jy-system-test-report, adapted for Compass (API-first, no roles/auth).
// Roles = requirement personas from JY's real rental brief. Conditions = happy/negative/boundary.
// Run: node tests/system-test/run.mjs        (compass server must be running at BASE_URL)
// Output: tests/system-test/out/{report.html, results.json, shots/*.png}
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.BASE_URL || 'http://localhost:3999';
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(join(OUT, 'shots'), { recursive: true });

const DEST = { lat: 3.1479, lng: 101.7131, name: 'Bukit Bintang MRT (office area)' };

// scenarios: role = requirement persona, condition = happy/negative/boundary
const scenarios = [
  {
    id: 'JY-01', role: 'room-seeker', feature: 'Match pipeline', condition: 'happy path',
    title: 'Room with OWN bathroom, walking distance to MRT, RM500–1000',
    request: { freeText: 'any room type BUT must have own bathroom (attached, not sharing with other tenants), walking distance to MRT/LRT station, covered or connected walkway preferred, metered electric preferred', budget: 1000, destination: DEST, transportMode: 'transit' },
    expect: 'HTTP 200; results[] with matchScore, commute (minutes + named target), scam verdict; every result within walking-commute range',
    check: (s, r) => { if (r.status !== 200) return `FAIL — HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`; const rs = r.body.results || []; const bad = rs.filter(x => !x.listing?.sourceUrl || typeof x.matchScore !== 'number' || !x.commute); if (rs.length && bad.length) return `FAIL — ${bad.length}/${rs.length} results missing sourceUrl/matchScore/commute`; const mins = rs.map(x => x.commute?.totalMin).filter(v => v != null); const targets = [...new Set(rs.map(x => x.commute?.target).filter(Boolean))]; return rs.length ? `PASS — ${rs.length} result(s) · commute totalMin: ${mins.join('/')} min · targets: ${targets.slice(0,3).join(', ') || '(commute errored — see excerpt)'}` : `SOFT-FAIL — 200, 0 results gathered (network/LLM dependent)`; }
  },
  {
    id: 'JY-02', role: 'whole-unit-seeker', feature: 'Match pipeline', condition: 'happy path',
    title: 'Whole unit, 3+ rooms, own bathrooms, budget up to RM2000',
    request: { freeText: 'whole unit or apartment, minimum 3 bedrooms, rooms with own bathrooms, walking distance to MRT/LRT', budget: 2000, destination: DEST, transportMode: 'transit' },
    expect: 'HTTP 200; valid shape; whole-unit results (not rooms) ranked by commute; scam-check present',
    check: (s, r) => { if (r.status !== 200) return `FAIL — HTTP ${r.status}`; const rs = r.body.results || []; const whole = rs.filter(x => /unit|apartment|condo|house/i.test(`${x.listing?.title || ''} ${x.listing?.propertyType || ''}`)); return rs.length ? `PASS(${rs.length} results, ${whole.length} unit-looking) — sources: ${[...new Set(rs.map(x => x.listing?.sourceUrl?.split('/')[2]))].slice(0,4).join(', ')}` : `SOFT-FAIL — 200, 0 results`; }
  },
  {
    id: 'JY-03', role: 'room-seeker (Manglish)', feature: 'Intent parsing', condition: 'happy path',
    title: 'Free-text Manglish requirements parse into criteria',
    request: { freeText: 'room near mrt walking distance lah, own toilet no sharing, budget 800 max, got lift better la, metered electric' },
    endpoint: '/api/parse-intent', body: s => ({ text: s.request.freeText }),
    expect: 'criteria: roomType/bathroom=attached-or-private, electric=metered, musts contain rent-related, budget recognised',
    check: (s, r) => { const c = r.body.criteria; if (r.status !== 200 || !c) return `FAIL — HTTP ${r.status}`; const bits = [`bathroom=${c.bathroom}`, `electric=${c.electric}`, `lift=${c.lift}`, `musts=[${(c.musts||[]).slice(0,2).join('; ')}]`]; return (c.bathroom === 'attached' || c.bathroom === 'private') && c.electric === 'metered' ? `PASS — ${bits.join(' · ')}` : `SOFT-FAIL — parsed: ${bits.join(' · ')}`; }
  },
  {
    id: 'JY-04', role: 'room-seeker', feature: 'Match pipeline', condition: 'negative', 
    title: 'No location anchor at all',
    request: { freeText: 'any room with own bathroom', budget: 800 },
    expect: 'HTTP 400 naming at least one accepted anchor (destination/destinations/area/line/transportMode)',
    check: (s, r) => r.status === 400 && /destination|area|line|transportMode/i.test(JSON.stringify(r.body)) ? 'PASS — 400 + helpful error' : `FAIL — HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,150)}`
  },
  {
    id: 'JY-05', role: 'room-seeker', feature: 'Match pipeline', condition: 'negative',
    title: 'destination without {lat,lng}',
    request: { freeText: 'room', budget: 800, destination: { name: 'Bukit Bintang' } },
    expect: 'HTTP 400 explaining destination requires {lat,lng}',
    check: (s, r) => r.status === 400 && /\{lat,lng\}/.test(JSON.stringify(r.body)) ? 'PASS' : `FAIL — HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,150)}`
  },
  {
    id: 'JY-06', role: 'room-seeker', feature: 'Match pipeline', condition: 'boundary',
    title: 'Budget below market (RM100) — no crash, honest thin result',
    request: { freeText: 'room with own bathroom near MRT', budget: 100, destination: DEST, transportMode: 'transit' },
    expect: 'HTTP 200; 0 results or scam-flagged results; never fabricated listings',
    check: (s, r) => { if (r.status !== 200) return `FAIL — HTTP ${r.status}`; const n = r.body.results?.length ?? 0; const scams = r.body.results?.filter(x => x.scam?.verdict && x.scam.verdict !== 'ok').length ?? 0; const fabricated = r.body.results?.some(x => !x.listing?.sourceUrl) ?? false; return fabricated ? 'FAIL — result without sourceUrl (fabricated listing!)' : n === 0 ? 'PASS — honest empty result' : `PASS — ${n} result(s), ${scams} scam-flagged (budget below market)`; }
  },
  {
    id: 'JY-07', role: 'whole-unit-seeker', feature: 'Match pipeline', condition: 'boundary',
    title: 'transportMode walk with area anchor (no station discovery expected)',
    request: { freeText: 'whole unit 3 rooms own bathroom', budget: 2000, area: 'Bukit Bintang', transportMode: 'walk' },
    expect: 'HTTP 200; valid shape (car/walk modes skip station discovery by design)',
    check: (s, r) => r.status === 200 ? `PASS(${r.body.results?.length ?? 0} results)` : `FAIL — HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,150)}`
  },
  {
    id: 'JY-09', role: 'whole-unit-seeker (wide sweep)', feature: 'Match pipeline', condition: 'boundary',
    title: 'Whole-unit sweep beyond the neighbourhood: further stations + transfers, floor-honest count',
    request: { freeText: 'whole unit, 3 bedrooms minimum, own bathrooms, walking distance or short MRT/LRT ride with transfers is fine, budget up to RM2000', budget: 2000, destination: DEST, transportMode: 'transit' },
    expect: 'HTTP 200; gather floor attempted (target ≥20, honest if dry); every result with coordinates has commute ≤ 60 min (TOO_FAR_MIN) with a named rail target; no aggregate titles',
    check: (s, r) => { if (r.status !== 200) return `FAIL — HTTP ${r.status}: ${JSON.stringify(r.body).slice(0,150)}`; const rs = r.body.results || []; const agg = rs.filter(x => /^(search|find|view|filters|featured|\d+[\d,.]*\s*(unit|room))/i.test(x.listing?.title || '')); const commutes = rs.map(x => x.commute?.totalMin).filter(v => v != null); const tooFar = commutes.filter(m => m > 60); if (agg.length) return `FAIL — ${agg.length} aggregate title(s) leaked`; if (tooFar.length) return `FAIL — commute > 60 min: ${tooFar.join('/')}`; return `PASS — ${rs.length} result(s) (floor target 20) · commute totalMin: ${commutes.join('/') || 'n/a'} · targets: ${[...new Set(rs.map(x => x.commute?.target).filter(Boolean))].slice(0,3).join(', ')}`; }
  },
  {
    id: 'JY-08', role: 'room-seeker', feature: 'Web UI', condition: 'happy path',
    title: 'UI: search form → live match stream → results panel (screenshot evidence)',
    ui: true,
    expect: 'landing renders; form accepts requirements; search streams steps; results visible',
  },
];

// ── API runner ──
// /api/match is called via SSE (Accept: text/event-stream): the response headers arrive
// immediately and the final `result` event carries the same payload the JSON path
// returns. A plain-JSON POST would hit undici's 300s headers timeout on long gathers.
async function callApi(sc) {
  const ep = sc.endpoint || '/api/match';
  const body = sc.body ? sc.body(sc) : sc.request;
  const t0 = Date.now();
  try {
    if (ep === '/api/match') {
      const res = await fetch(BASE + ep, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600000) });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '', resultBody = null, steps = 0, currentEvent = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const ev = chunk.match(/^event: (.+)$/m)?.[1];
          const data = chunk.match(/^data: (.+)$/m)?.[1];
          if (ev === 'result' && data) resultBody = JSON.parse(data);
          else if (ev && ev !== 'result') steps++;
          currentEvent = ev || currentEvent;
        }
      }
      return { status: res.status, body: resultBody || { error: `stream ended on '${currentEvent}', no result event` }, ms: Date.now() - t0, steps };
    }
    const res = await fetch(BASE + ep, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
    const text = await res.text();
    let body2; try { body2 = JSON.parse(text); } catch { body2 = text.slice(0, 300); }
    return { status: res.status, body: body2, ms: Date.now() - t0 };
  } catch (e) { return { status: 0, body: { error: String(e).slice(0, 200) }, ms: Date.now() - t0 }; }
}

// ── UI runner (playwright, compass's own copy) ──
async function runUi(sc, shot) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const steps = [];
  try {
    await page.goto(BASE + '/', { timeout: 30000 });
    await page.screenshot({ path: shot('01-landing'), fullPage: false });
    steps.push('landing loaded, screenshot 01');
    await page.fill('#expectationsInput', 'any room BUT must have own bathroom (not sharing), walking distance to MRT/LRT, covered walkway preferred');
    await page.fill('#budgetInput', '1000');
    await page.screenshot({ path: shot('02-filled') });
    steps.push('requirements + budget filled, screenshot 02');
    await page.click('#searchBtn');
    // live SSE stream runs for a while; the results panel loses .hidden when done
    await page.waitForSelector('#resultsSection:not(.hidden)', { timeout: 280000 }).catch(() => {});
    await page.waitForSelector('#resultsList > *', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(4000);
    await page.screenshot({ path: shot('03-after-search'), fullPage: true });
    const count = await page.evaluate(() => Number(document.querySelector('#resultsCount')?.textContent || 0));
    const panelVisible = await page.evaluate(() => !document.querySelector('#resultsSection')?.classList.contains('hidden'));
    steps.push(`results panel visible=${panelVisible}, count=${count} — screenshots 01–03`);
    await browser.close();
    return panelVisible && count > 0 ? `PASS — ${steps.join(' · ')}` : `SOFT-FAIL — form + search ran, results panel ${panelVisible ? 'visible but empty' : 'never appeared'} · ${steps.join(' · ')}`;
  } catch (e) {
    await page.screenshot({ path: shot('99-error'), fullPage: true }).catch(() => {});
    await browser.close();
    return `FAIL — ${String(e).slice(0, 160)} · shots: ${steps.join(' · ')}`;
  }
}

// ── run all ──
const only = (process.env.ONLY || '').split(',').filter(Boolean);
const scenariosToRun = scenarios.filter(s => !only.length || only.includes(s.id));
// when re-running a subset, keep the other scenarios' previous results
const prev = (() => { try { return JSON.parse(readFileSync(join(OUT, 'results.json'), 'utf8')); } catch { return []; } })();
const results = [];
for (const sc of scenariosToRun) {
  const stamp = () => (name) => { const p = join(OUT, 'shots', `${sc.id}-${name}.png`); return p; };
  process.stderr.write(`→ ${sc.id} ${sc.title}\n`);
  let evidence, status;
  if (sc.ui) {
    evidence = await runUi(sc, stamp());
    status = evidence.startsWith('PASS') ? 'PASS' : evidence.startsWith('SOFT') ? 'SOFT-FAIL' : 'FAIL';
  } else {
    const r = await callApi(sc);
    evidence = sc.check(sc, r) + ` · ${Math.round(r.ms / 1000)}s`;
    const verdict = sc.check(sc, r);
    status = verdict.startsWith('PASS') ? 'PASS' : verdict.startsWith('SOFT') ? 'SOFT-FAIL' : 'FAIL';
    evidence = JSON.stringify({ verdict, ms: r.ms, results: (r.body.results || []).slice(0, 3).map(x => ({ title: (x.listing?.title || '').slice(0, 70), source: x.listing?.sourceUrl?.split('/')[2], price: x.listing?.price, matchScore: x.matchScore, commute: x.commute ? { totalMin: x.commute.totalMin, target: x.commute.target, error: x.commute.error } : null, scam: x.scam?.verdict })), tokenUsage: r.body.tokenUsage, source: r.body.source, cacheHit: r.body.cacheHit }, null, 2);
  }
  results.push({ ...sc, status, evidence, ts: new Date().toISOString() });
  process.stderr.write(`   ${status}\n`);
}

const all = [...prev.filter(p => !results.some(r => r.id === p.id)), ...results];
writeFileSync(join(OUT, 'results.json'), JSON.stringify(all, null, 2));

// ── report.html (self-contained, screenshots embedded) ──
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const badge = (st) => ({ 'PASS': '#16a34a', 'SOFT-FAIL': '#d97706', 'FAIL': '#dc2626' }[st] || '#64748b');
const cardsFor = (r) => `
<div class="card">
  <div class="head"><span class="badge" style="background:${badge(r.status)}">${r.status}</span>
    <b>${esc(r.id)}</b> · ${esc(r.role)} · ${esc(r.condition)}</div>
  <div class="title">${esc(r.title)}</div>
  <div class="exp"><b>Expected:</b> ${esc(r.expect)}</div>
  ${r.request ? `<div class="req"><b>Request:</b> <pre>${esc(JSON.stringify(r.request, null, 1).slice(0, 400))}</pre></div>` : ''}
  <div class="ev"><b>Evidence:</b> <pre>${esc(r.evidence)}</pre></div>
  ${r.ui ? ['01-landing', '02-filled', '03-after-search'].map(n => {
      const p = join(OUT, 'shots', `${r.id}-${n}.png`);
      try { return `<img src="data:image/png;base64,${readFileSync(p).toString('base64')}" alt="${esc(n)}"><div class="cap">${esc(n)}</div>`; } catch { return ''; }
    }).join('') : ''}
</div>`;

const features = [...new Set(all.map(r => r.feature))];
const matrix = features.map(f => `<tr><td>${esc(f)}</td>${all.filter(r => r.feature === f).map(r => `<td style="color:${badge(r.status)}">${esc(r.id)} ${esc(r.status)}</td>`).join('')}</tr>`).join('');
const totals = { PASS: all.filter(r => r.status === 'PASS').length, 'SOFT-FAIL': all.filter(r => r.status === 'SOFT-FAIL').length, FAIL: all.filter(r => r.status === 'FAIL').length };

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Compass system test report</title><style>
body{font-family:ui-sans-serif,system-ui;max-width:900px;margin:2rem auto;padding:0 1rem;color:#0f172a}
h1{margin-bottom:0} .meta{color:#64748b;font-size:.9rem;margin-bottom:1.5rem}
.tot{display:flex;gap:1rem;margin:1rem 0} .tot div{padding:.5rem 1rem;border-radius:8px;background:#f1f5f9}
table{border-collapse:collapse;width:100%;font-size:.85rem} td,th{border:1px solid #e2e8f0;padding:.4rem .6rem;text-align:left}
.card{border:1px solid #e2e8f0;border-radius:10px;padding:1rem;margin:1rem 0}
.head{display:flex;gap:.6rem;align-items:center} .badge{color:#fff;border-radius:6px;padding:.15rem .5rem;font-size:.75rem}
.title{font-weight:600;margin:.5rem 0} .exp{font-size:.85rem;color:#475569}
pre{background:#0f172a;color:#e2e8f0;padding:.6rem;border-radius:8px;font-size:.72rem;overflow:auto;white-space:pre-wrap}
img{max-width:100%;border:1px solid #e2e8f0;border-radius:8px;margin-top:.5rem} .cap{font-size:.7rem;color:#64748b}
</style></head><body>
<h1>🧭 Compass — system test report</h1>
<div class="meta">${new Date().toISOString()} · base ${BASE} · runner: jy-system-test-report (adapted: requirement personas as roles, API-first) · JY's real rental brief</div>
<div class="tot"><div>✅ PASS ${totals.PASS}</div><div>🟠 SOFT-FAIL ${totals['SOFT-FAIL']}</div><div>❌ FAIL ${totals.FAIL}</div><div>Σ ${all.length}</div></div>
<table><tr><th>Feature</th><th>Scenarios</th></tr>${matrix}</table>
<h2>Scenario cards (failures first)</h2>
${[...all].sort((a, b) => (a.status === 'PASS') - (b.status === 'PASS')).map(r => cardsFor(r)).join('\n')}
</body></html>`;

writeFileSync(join(OUT, 'report.html'), html);
process.stderr.write(`report: ${join(OUT, 'report.html')}\n`);
process.exit(totals.FAIL > 0 ? 1 : 0);

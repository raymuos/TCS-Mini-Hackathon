/* UI controller */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const E = window.Engine, I = window.Insights;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const state = { raw: {}, ds: null, model: null, charts: {}, busy: false };

  const store = {
    get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  };

  /* ------------------------------------------------------------ data load */
  const parse = (text) => Papa.parse(text, { header: true, skipEmptyLines: true, transformHeader: (h) => h.trim() }).data;

  function tryBuild() {
    const r = state.raw;
    ['orders', 'prep', 'calendar'].forEach((k) => { const el = $('f_' + k); el.classList.toggle('ok', !!r[k]); el.querySelector('.btn').textContent = r[k] ? 'Loaded ✓' : 'Upload…'; });
    if (!(r.orders && r.prep && r.calendar)) {
      $('dataStatus').textContent = 'Loaded: ' + ['orders', 'prep', 'calendar'].filter((k) => r[k]).join(', ') + ' - waiting for the rest.';
      return;
    }
    try {
      const ds = E.buildDataset(r);
      if (!ds.dates.length || !ds.items.size) throw new Error('No usable rows - check the column headers.');
      state.ds = ds; state.model = E.fitModel(ds);
    } catch (e) { $('dataStatus').textContent = 'Could not read data: ' + e.message; return; }
    const ds = state.ds;
    $('dataStatus').textContent = ds.dates.length + ' days (' + ds.dates[0] + ' → ' + ds.dates.at(-1) + '), ' + ds.items.size + ' items. Train: ' + ds.trainDates.length + ' days' + (ds.testDates.length ? ', test: ' + ds.testDates.length + ' days.' : ' (no held-out test set).');
    $('btRange').textContent = ds.testDates.length ? '(' + ds.testDates[0] + ' → ' + ds.testDates.at(-1) + ')' : '';
    fillDates();
    $('btnPredict').disabled = false;
    $('btnBacktest').disabled = !ds.testDates.length;
    renderWasteChart();
    $('btKpis').innerHTML = ''; destroy('chBt'); destroy('chBtWaste'); $('btNote').textContent = '';
    predict(false);
    if (ds.testDates.length) runBacktest();
  }

  function fillDates() {
    const sel = $('selDate'), prev = sel.value, ds = state.ds;
    const test = new Set(ds.testDates);
    sel.innerHTML = ds.dates.map((d) => {
      const c = ds.cal.get(d);
      const tags = [c.festival, c.promo, c.event].filter(Boolean).join(', ');
      return '<option value="' + d + '">' + d + ' ' + (c.dow || '').slice(0, 3) + (tags ? ' · ' + esc(tags) : '') + (test.has(d) ? ' [test]' : '') + '</option>';
    }).join('');
    sel.value = ds.dates.includes(prev) ? prev : (ds.dates.includes('2026-11-08') ? '2026-11-08' : ds.testDates[0] || ds.dates.at(-1));
  }

  async function loadSample() {
    const S = window.SAMPLE_DATA;
    state.raw = { orders: parse(S.orders), prep: parse(S.prep), calendar: parse(S.calendar) };
    tryBuild();
  }

  document.querySelectorAll('.file input').forEach((inp) => inp.addEventListener('change', async (ev) => {
    const f = ev.target.files[0]; if (!f) return;
    state.raw[ev.target.dataset.k] = parse(await f.text());
    tryBuild();
  }));

  /* ------------------------------------------------------------- predict */
  const cfg = () => ({ apiKey: $('apiKey').value.trim(), model: $('modelName').value.trim(), mode: $('selMode').value, policy: $('selPolicy').value });

  async function predict(useAI) {
    if (!state.ds || state.busy) return;
    const c = cfg(), date = $('selDate').value, slot = $('selSlot').value;
    const pred = E.predictSlot(state.model, state.ds, date, slot, { mode: c.mode, policy: c.policy });
    render(I.fallbackInsights(pred), true);   // instant deterministic view first
    if (!useAI) return;
    state.busy = true;
    const btn = $('btnPredict'); btn.disabled = true; btn.innerHTML = '<span class="spin"></span>Analyzing…';
    try {
      const res = await I.getInsights(E, state.model, state.ds, pred, c);
      render(res, false);
    } finally { state.busy = false; btn.disabled = false; btn.textContent = 'Predict & Analyze'; }
  }

  function render(res, preview) {
    const p = res.pred, c = p.cal;
    // mode badge
    const mb = $('modeBadge');
    if (res.source === 'gemini') { mb.textContent = 'Gemini · ' + (cfg().model || I.DEFAULT_MODEL); mb.className = 'mode ai'; }
    else { mb.textContent = 'Offline Heuristic Mode'; mb.className = 'mode off'; }

    // banner
    const b = $('banner'), icons = { red: '🚨', amber: '⚠️', green: '✅' };
    b.className = 'banner ' + res.alert.severity;
    b.firstElementChild.textContent = icons[res.alert.severity];
    $('bannerText').textContent = res.alert.message;

    // KPIs
    $('k1').textContent = p.totalPred;
    $('k1s').textContent = 'baseline ' + Math.round(p.totalBase) + ' × ' + p.multiplier.toFixed(2) + ' · prep total ' + p.totalRec;
    $('k2').innerHTML = '<span class="pill ' + p.level + '" style="font-size:20px;padding:3px 16px">' + p.level + '</span>';
    $('k2s').textContent = Math.round(p.ratio * 100) + '% of typical ' + p.slot + ' (' + Math.round(p.mu) + ')';
    const trig = [c.festival || (c.holiday ? 'Holiday' : ''), c.promo, c.event].filter(Boolean);
    $('k3').textContent = (trig.length ? trig.join(' + ') : 'None') + (c.weekend ? ' + Weekend' : '');
    $('k3s').textContent = p.multParts.length ? 'uplift ×' + p.multiplier.toFixed(2) + ' (' + p.multParts.map((x) => esc(x.label) + ' +' + Math.round(x.pct * 100) + '%').join(', ') + ')' : (c.weekend ? 'weekend baseline' : 'regular weekday');
    const t = p.topShortage;
    $('k4').textContent = t ? t.item : 'None';
    $('k4s').textContent = t ? 'predict ' + t.pred + ' vs usually prepared ' + Math.round(t.histAvgPrepared) + ' · sold out in ' + Math.round(t.stockoutPct) + '% of past ' + p.slot + 's' : 'no item at high shortage risk';

    // table
    $('prepSub').textContent = p.date + ' · ' + p.slot;
    $('prepBody').innerHTML = p.items.map((r) =>
      '<tr><td><b>' + esc(r.item) + '</b><span class="cat">' + esc(r.category) + '</span></td>' +
      '<td class="n">' + r.prepTime + ' min</td><td class="n">' + r.pred + '</td>' +
      '<td class="n rec">' + r.rec + '</td>' +
      '<td><span class="badge r-' + r.shortage + '">' + r.shortage + '</span></td>' +
      '<td><span class="badge r-' + r.wastage + '">' + r.wastage + '</span></td>' +
      '<td class="tip">' + esc(r.tip) + '<span class="cat">buffer +' + Math.round(r.buffer * 100) + '% (' + esc(r.bufferWhy) + ')</span></td></tr>').join('');
    $('prepFoot').innerHTML = '<tr><td>Total</td><td></td><td class="n">' + p.totalPred + '</td><td class="n">' + p.totalRec + '</td><td colspan="3"></td></tr>';

    // AI box
    $('aiSrc').textContent = res.source === 'gemini' ? '(Gemini)' : '(offline heuristic)';
    $('aiBody').style.color = 'inherit';
    $('aiBody').innerHTML = '<ul class="reason">' + res.reasoning.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
    let note = res.note || '';
    if (res.source === 'gemini' && Math.abs(p.multiplier - p.detMultiplier) > 0.004) note = 'Gemini adjusted the statistical multiplier ×' + p.detMultiplier.toFixed(2) + ' → ×' + p.multiplier.toFixed(2) + '.';
    if (preview && !note) note = 'Press “Predict & Analyze” to ask Gemini for an event-aware explanation.';
    $('aiNote').textContent = note;
  }

  /* --------------------------------------------------------------- charts */
  function destroy(id) { if (state.charts[id]) { state.charts[id].destroy(); delete state.charts[id]; } }

  function renderWasteChart() {
    destroy('chWaste');
    const stats = Object.values(state.model.itemStats).sort((a, b) => b.wastagePct - a.wastagePct);
    state.charts.chWaste = new Chart($('chWaste'), {
      type: 'bar',
      data: { labels: stats.map((s) => s.item), datasets: [{ data: stats.map((s) => +s.wastagePct.toFixed(1)), backgroundColor: stats.map((s) => s.highWaste ? '#dc2626' : '#94a3b8') }] },
      options: {
        indexAxis: 'y', maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => c.raw + '% wasted' + (c.raw > E.CFG.highWastePct ? ' (high-wastage)' : '') } } },
        scales: { x: { title: { display: true, text: '% of prepared units unsold (red > 20%)' }, beginAtZero: true } }
      }
    });
  }

  function runBacktest() {
    if (!state.ds || !state.ds.testDates.length) return;
    const c = cfg(), bt = E.runBacktest(state.model, state.ds, { mode: c.mode, policy: c.policy });
    const card = (l, v, s, cls) => '<div class="kpi"><div class="l">' + l + '</div><div class="v ' + (cls || '') + '">' + v + '</div><div class="s">' + s + '</div></div>';
    $('btKpis').innerHTML =
      card('Forecast accuracy', bt.accuracySlot.toFixed(1) + '%', 'slot totals, ' + bt.n + ' slots · per-item ' + bt.accuracyItem.toFixed(1) + '%') +
      card('Wastage reduced (all items)', bt.wasteSavedPct.toFixed(1) + '%', bt.wasteActual + ' → ' + bt.wasteModel + ' units') +
      card('Wastage reduced (watchlist items)', bt.hwSavedPct.toFixed(1) + '%', 'Brownie, Veg Wrap, Cold Coffee: ' + bt.hwActual + ' → ' + bt.hwModel + ' units') +
      card('Stockouts prevented', bt.prevented + ' / ' + bt.stockouts, 'sold-out item-slots where model preps more than was prepared') +
      card('Service level', bt.fillRate.toFixed(1) + '%', bt.underItems + ' item-slots under-prepped by ' + bt.underUnits + ' units total');

    destroy('chBt');
    state.charts.chBt = new Chart($('chBt'), {
      type: 'line',
      data: {
        labels: bt.slots.map((s) => s.label),
        datasets: [
          { label: 'Actual orders', data: bt.slots.map((s) => s.actual), borderColor: '#1b2430', backgroundColor: '#1b2430', tension: .25, pointRadius: bt.slots.map((s) => s.tag ? 5 : 2) },
          { label: 'Predicted', data: bt.slots.map((s) => s.predicted), borderColor: '#e8590c', backgroundColor: '#e8590c', borderDash: [6, 3], tension: .25, pointRadius: bt.slots.map((s) => s.tag ? 5 : 2) }
        ]
      },
      options: {
        maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
        plugins: { tooltip: { callbacks: { afterBody: (it) => { const s = bt.slots[it[0].dataIndex]; return s.tag ? ['Calendar: ' + s.tag, 'Level: ' + s.level] : ['Level: ' + s.level]; } } } },
        scales: { x: { ticks: { maxTicksLimit: 14, maxRotation: 60 } }, y: { title: { display: true, text: 'orders per slot' } } }
      }
    });

    destroy('chBtWaste');
    const items = bt.items.slice().sort((a, b) => b.wasteActual - a.wasteActual);
    state.charts.chBtWaste = new Chart($('chBtWaste'), {
      type: 'bar',
      data: { labels: items.map((i) => i.item), datasets: [
        { label: 'Actual wastage', data: items.map((i) => i.wasteActual), backgroundColor: '#94a3b8' },
        { label: 'Model wastage', data: items.map((i) => i.wasteModel), backgroundColor: '#e8590c' } ] },
      options: { maintainAspectRatio: false, animation: false, scales: { x: { ticks: { maxRotation: 40 } }, y: { title: { display: true, text: 'unsold units' } } } }
    });

    const pol = E.POLICIES[bt.policy].label;
    $('btNote').textContent = 'Policy: ' + pol + ' · multiplier: ' + (bt.mode === 'learned' ? 'learned from Oct' : 'plan heuristic') +
      '. The model is fit on training days only. Trade-off: extra buffer on sell-out-prone items prevents stockouts but adds waste there, while waste on the watchlist items drops sharply. Switch the buffer policy and re-run to see it.';
  }

  /* ----------------------------------------------------------------- init */
  $('selPolicy').innerHTML = Object.entries(E.POLICIES).map(([k, v]) => '<option value="' + k + '">' + esc(v.label) + '</option>').join('');
  $('selPolicy').value = E.CFG.defaultPolicy;
  $('modelName').value = store.get('qsr_model') || I.DEFAULT_MODEL;
  $('apiKey').value = store.get('qsr_key');
  $('apiKey').addEventListener('change', () => store.set('qsr_key', $('apiKey').value.trim()));
  $('modelName').addEventListener('change', () => store.set('qsr_model', $('modelName').value.trim()));
  $('btnSample').addEventListener('click', loadSample);
  $('btnPredict').addEventListener('click', () => predict(true));
  $('btnBacktest').addEventListener('click', runBacktest);
  $('btnAssume').addEventListener('click', () => $('dlg').showModal());
  ['selDate', 'selSlot'].forEach((id) => $(id).addEventListener('change', () => predict(false)));
  ['selMode', 'selPolicy'].forEach((id) => $(id).addEventListener('change', () => { predict(false); if (state.ds && state.ds.testDates.length) runBacktest(); }));
  loadSample();
})();

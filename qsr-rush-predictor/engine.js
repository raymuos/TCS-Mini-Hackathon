/* QSR Order Rush Predictor - deterministic engine (no DOM, runs in browser and Node). */
(function (root) {
  'use strict';

  const SLOTS = ['Breakfast', 'Lunch', 'Evening', 'Dinner'];

  const CFG = {
    testDays: 14,            // last N calendar days = backtest set (Nov 1-14 for the sample data)
    highWastePct: 20,        // WastageRate above this => High-Wastage item
    stockoutPct: 30,         // stockout rate above this => Stockout-prone
    defaultPolicy: 'balanced',
    lowCut: 0.75,
    highCut: 1.2,
    planMult: { promo: 0.15, event: 0.20, holiday: 0.35, majorFestival: 0.60 },
    majorFestivals: ['diwali'],
    minGroupDays: 3,
    maxMult: 2.0
  };

  // Safety-buffer policies: [high-wastage item, standard, stockout-prone / rush slot]
  const POLICIES = {
    plan:     { label: 'Plan as specified (2% / 5% / 12%)', waste: 0.02, std: 0.05, high: 0.12 },
    balanced: { label: 'Balanced (2% / 3% / 8%)',           waste: 0.02, std: 0.03, high: 0.08 },
    lean:     { label: 'Lean - minimise waste (0% / 2% / 5%)', waste: 0.0, std: 0.02, high: 0.05 }
  };

  const none = (v) => (v === undefined || v === null || String(v).trim() === '' || /^(none|nan|null)$/i.test(String(v).trim())) ? null : String(v).trim();
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const round1 = (x) => Math.round(x * 10) / 10;

  /* ---------------------------------------------------------------- dataset */
  function buildDataset(raw) {
    const cal = new Map();
    (raw.calendar || []).forEach((r) => {
      if (!r.date) return;
      cal.set(r.date, {
        date: r.date,
        dow: r.day_of_week,
        weekend: num(r.is_weekend) === 1,
        holiday: num(r.is_holiday) === 1,
        festival: none(r.festival_name),
        promo: none(r.promotion),
        event: none(r.local_event)
      });
    });

    const demand = new Map(); // date|slot|item -> orders qty (summed over channels)
    (raw.orders || []).forEach((r) => {
      const k = [r.date, r.time_period, r.menu_item].join('|');
      demand.set(k, (demand.get(k) || 0) + num(r.quantity_ordered));
    });

    const prep = new Map();  // date|slot|item -> prep row
    const items = new Map(); // item -> {category, prepTimes[]}
    (raw.prep || []).forEach((r) => {
      const k = [r.date, r.time_period, r.menu_item].join('|');
      prep.set(k, {
        date: r.date, slot: r.time_period, item: r.menu_item,
        prepTime: num(r.prep_time_mins), prepared: num(r.quantity_prepared),
        sold: num(r.quantity_sold), unsold: num(r.unsold_quantity)
      });
      if (!items.has(r.menu_item)) items.set(r.menu_item, { category: r.item_category, prepTimes: [] });
      items.get(r.menu_item).prepTimes.push(num(r.prep_time_mins));
      // if orders file lacks this key, fall back to units sold
      if (!demand.has(k)) demand.set(k, num(r.quantity_sold));
    });

    const dates = Array.from(new Set([...cal.keys(), ...Array.from(prep.values()).map((p) => p.date)])).sort();
    dates.forEach((d) => {
      if (!cal.has(d)) {
        const dt = new Date(d + 'T00:00:00Z');
        const dow = dt.getUTCDay();
        cal.set(d, { date: d, dow: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][dow],
          weekend: dow === 0 || dow === 6, holiday: false, festival: null, promo: null, event: null });
      }
    });

    const nTest = dates.length > CFG.testDays + 7 ? CFG.testDays : 0;
    const testDates = nTest ? dates.slice(-nTest) : [];
    const trainDates = nTest ? dates.slice(0, -nTest) : dates.slice();
    return { cal, demand, prep, items, dates, trainDates, testDates };
  }

  const isEventDay = (c) => !!(c.holiday || c.promo || c.event);
  const d_get = (ds, d, s, i) => ds.demand.get([d, s, i].join('|')) || 0;

  /* ------------------------------------------------------------------- fit */
  function fitModel(ds) {
    const itemNames = Array.from(ds.items.keys());
    const train = ds.trainDates;

    // baseline groups: (slot, weekend) over NON-event training days (event days would inflate the baseline)
    const baseline = {}, avgPrepared = {}, groupDays = {};
    SLOTS.forEach((s) => {
      baseline[s] = { true: {}, false: {} };
      avgPrepared[s] = { true: {}, false: {} };
      groupDays[s] = { true: 0, false: 0 };
      [true, false].forEach((wk) => {
        let days = train.filter((d) => ds.cal.get(d).weekend === wk && !isEventDay(ds.cal.get(d)));
        if (days.length < CFG.minGroupDays) days = train.filter((d) => ds.cal.get(d).weekend === wk);
        groupDays[s][wk] = days.length;
        itemNames.forEach((it) => {
          baseline[s][wk][it] = mean(days.map((d) => d_get(ds, d, s, it)));
          avgPrepared[s][wk][it] = mean(days.map((d) => (ds.prep.get([d, s, it].join('|')) || {}).prepared || 0));
        });
      });
    });

    // slot averages across ALL training days (per time period)
    const slotMu = {};
    SLOTS.forEach((s) => {
      slotMu[s] = mean(train.map((d) => sum(itemNames.map((it) => d_get(ds, d, s, it)))));
    });

    // item stats on training data
    const itemStats = {};
    itemNames.forEach((it) => {
      const rows = [];
      train.forEach((d) => SLOTS.forEach((s) => { const p = ds.prep.get([d, s, it].join('|')); if (p) rows.push(p); }));
      const prepared = sum(rows.map((r) => r.prepared));
      const unsold = sum(rows.map((r) => r.unsold));
      const stockBySlot = {};
      SLOTS.forEach((s) => {
        const rs = rows.filter((r) => r.slot === s);
        stockBySlot[s] = rs.length ? (100 * rs.filter((r) => r.unsold === 0).length) / rs.length : 0;
      });
      itemStats[it] = {
        item: it,
        category: ds.items.get(it).category,
        prepTime: round1(mean(ds.items.get(it).prepTimes)),
        wastagePct: prepared ? (100 * unsold) / prepared : 0,
        stockoutPct: rows.length ? (100 * rows.filter((r) => r.unsold === 0).length) / rows.length : 0,
        stockoutBySlot: stockBySlot,
        highWaste: prepared ? (100 * unsold) / prepared > CFG.highWastePct : false
      };
    });

    const model = { items: itemNames, baseline, avgPrepared, slotMu, itemStats, groupDays, trainDates: train };
    model.learned = learnEventUplift(ds, model);
    return model;
  }

  /* Learn event uplift from the training period: ln(actual / baseline) per day regressed on
     [holiday, promo, local_event] flags (ridge, no intercept; baseline is built from non-event days). */
  function learnEventUplift(ds, model) {
    const rows = [];
    ds.trainDates.forEach((d) => {
      const c = ds.cal.get(d);
      if (!isEventDay(c)) return;
      let act = 0, base = 0;
      SLOTS.forEach((s) => {
        act += sum(model.items.map((it) => d_get(ds, d, s, it)));
        base += sum(model.items.map((it) => model.baseline[s][c.weekend][it]));
      });
      if (act > 0 && base > 0) rows.push({ x: [c.holiday ? 1 : 0, c.promo ? 1 : 0, c.event ? 1 : 0], y: Math.log(act / base), date: d });
    });
    const plan = { holiday: CFG.planMult.holiday, promo: CFG.planMult.promo, event: CFG.planMult.event };
    if (rows.length < 3) return { coef: plan, n: rows.length, source: 'plan-default', days: rows };
    const lam = 0.05, A = [[lam, 0, 0], [0, lam, 0], [0, 0, lam]], b = [0, 0, 0];
    rows.forEach((r) => { for (let i = 0; i < 3; i++) { b[i] += r.x[i] * r.y; for (let j = 0; j < 3; j++) A[i][j] += r.x[i] * r.x[j]; } });
    const beta = solve3(A, b).map((v) => Math.min(0.6, Math.max(0, v)));
    // coefficients are in log space; convert to approximate % uplift
    const pct = beta.map((v) => Math.exp(v) - 1);
    return { coef: { holiday: pct[0], promo: pct[1], event: pct[2] }, logCoef: beta, n: rows.length, source: 'learned', days: rows };
  }

  function solve3(A, b) {
    const M = A.map((r, i) => [...r, b[i]]);
    for (let i = 0; i < 3; i++) {
      let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
      [M[i], M[p]] = [M[p], M[i]];
      for (let r = i + 1; r < 3; r++) { const f = M[r][i] / M[i][i]; for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c]; }
    }
    const x = [0, 0, 0];
    for (let i = 2; i >= 0; i--) { let s = M[i][3]; for (let j = i + 1; j < 3; j++) s -= M[i][j] * x[j]; x[i] = s / M[i][i]; }
    return x;
  }

  /* ------------------------------------------------------------ multiplier */
  function eventMultiplier(model, c, mode) {
    const parts = [];
    let m = 1;
    if (mode === 'plan') {
      const major = c.festival && CFG.majorFestivals.includes(c.festival.toLowerCase());
      if (c.holiday || c.festival) { const v = major ? CFG.planMult.majorFestival : CFG.planMult.holiday; m += v; parts.push({ label: c.festival || 'Holiday', pct: v }); }
      if (c.promo) { m += CFG.planMult.promo; parts.push({ label: c.promo, pct: CFG.planMult.promo }); }
      if (c.event) { m += CFG.planMult.event; parts.push({ label: c.event, pct: CFG.planMult.event }); }
      m = Math.min(m, CFG.maxMult);
    } else {
      const k = model.learned.coef;
      // log-additive so stacked events are sub-linear like in the data
      let lg = 0;
      if (c.holiday || c.festival) { const v = k.holiday; lg += Math.log(1 + v); parts.push({ label: c.festival || 'Holiday', pct: v }); }
      if (c.promo) { lg += Math.log(1 + k.promo); parts.push({ label: c.promo, pct: k.promo }); }
      if (c.event) { lg += Math.log(1 + k.event); parts.push({ label: c.event, pct: k.event }); }
      m = Math.min(Math.exp(lg), CFG.maxMult);
    }
    return { value: m, parts };
  }

  /* --------------------------------------------------------------- predict */
  function classify(total, mu) {
    const r = mu ? total / mu : 1;
    return { ratio: r, level: r < CFG.lowCut ? 'Low' : r > CFG.highCut ? 'High' : 'Normal' };
  }

  function predictSlot(model, ds, date, slot, opts) {
    opts = opts || {};
    const mode = opts.mode || 'learned';
    const pol = POLICIES[opts.policy || CFG.defaultPolicy];
    const c = ds.cal.get(date);
    const em = eventMultiplier(model, c, mode);
    const M = opts.multiplier != null ? opts.multiplier : em.value;
    const wk = c.weekend;

    let rows = model.items.map((it) => {
      const base = model.baseline[slot][wk][it] || 0;
      return { item: it, base, pred: Math.round(base * M) };
    });
    const totalBase = sum(rows.map((r) => r.base));
    const totalPred = sum(rows.map((r) => r.pred));
    const cl = classify(totalPred, model.slotMu[slot]);

    rows = rows.map((r) => {
      const st = model.itemStats[r.item];
      const so = st.stockoutBySlot[slot];
      const avgPrep = model.avgPrepared[slot][wk][r.item];
      let buffer = pol.std, bufferWhy = 'standard';
      if (st.highWaste) { buffer = pol.waste; bufferWhy = 'high-wastage item'; }
      else if (so > CFG.stockoutPct || cl.level === 'High') { buffer = pol.high; bufferWhy = so > CFG.stockoutPct ? 'stockout-prone' : 'rush slot'; }
      const rec = r.pred === 0 ? 0 : Math.ceil(r.pred * (1 + buffer));

      let shortage = 'Low';
      if (r.pred > avgPrep || so > 50) shortage = 'High';
      else if (so > CFG.stockoutPct || r.pred > 0.92 * avgPrep) shortage = 'Medium';
      let wastage = 'Low';
      if (st.wastagePct > CFG.highWastePct) wastage = cl.level === 'High' ? 'Medium' : 'High';
      else if (st.wastagePct > 12) wastage = 'Medium';

      return Object.assign({}, r, {
        category: st.category, prepTime: st.prepTime, rec, buffer, bufferWhy,
        histAvgPrepared: avgPrep, wastagePct: st.wastagePct, stockoutPct: so,
        shortage, wastage, tip: ''
      });
    }).sort((a, b) => b.pred - a.pred);

    rows.forEach((r) => { r.tip = templateTip(r, cl.level, slot); });

    const risky = rows.filter((r) => r.shortage === 'High').sort((a, b) => (b.pred / (b.histAvgPrepared || 1)) - (a.pred / (a.histAvgPrepared || 1)));
    return {
      date, slot, cal: c, multiplier: M, detMultiplier: em.value, multParts: em.parts, mode,
      totalBase, totalPred, totalRec: sum(rows.map((r) => r.rec)),
      mu: model.slotMu[slot], ratio: cl.ratio, level: cl.level, items: rows,
      topShortage: risky[0] || null
    };
  }

  function templateTip(r, level, slot) {
    if (r.wastage === 'High') return 'Cook in small batches; high historical waste (' + r.wastagePct.toFixed(0) + '%).';
    if (r.shortage === 'High' && r.prepTime >= 12) return 'Long prep (' + r.prepTime + ' min): start early, ' + (level === 'High' ? 'rush expected.' : 'often sells out.');
    if (r.shortage === 'High') return 'Sells out often in ' + slot + ': keep a ready buffer.';
    if (r.prepTime >= 12) return 'Start ' + r.prepTime + ' min ahead of slot.';
    return 'Standard prep.';
  }

  /* -------------------------------------------------------------- backtest */
  function runBacktest(model, ds, opts) {
    opts = opts || {};
    const slots = [];
    const items = {};
    let wasteActual = 0, wasteModel = 0, stockouts = 0, prevented = 0, underItems = 0, underUnits = 0;
    let hwActual = 0, hwModel = 0, soldTotal = 0, servedTotal = 0, itemApeSum = 0, itemApeN = 0, slotApeSum = 0;

    ds.testDates.forEach((d) => SLOTS.forEach((s) => {
      const p = predictSlot(model, ds, d, s, { mode: opts.mode, policy: opts.policy });
      let actual = 0, wa = 0, wm = 0;
      p.items.forEach((r) => {
        const row = ds.prep.get([d, s, r.item].join('|'));
        if (!row) return;
        const sold = row.sold;
        actual += d_get(ds, d, s, r.item);
        const a = Math.max(0, row.prepared - row.sold);
        const m = Math.max(0, r.rec - row.sold);
        wa += a; wm += m;
        soldTotal += sold; servedTotal += Math.min(r.rec, sold);
        if (row.unsold === 0) { stockouts++; if (r.rec > row.prepared) prevented++; }
        if (r.rec < sold) { underItems++; underUnits += sold - r.rec; }
        const demand = d_get(ds, d, s, r.item);
        if (demand > 0) { itemApeSum += Math.abs(r.pred - demand) / demand; itemApeN++; }
        if (model.itemStats[r.item].highWaste) { hwActual += a; hwModel += m; }
        const it = items[r.item] || (items[r.item] = { item: r.item, wasteActual: 0, wasteModel: 0 });
        it.wasteActual += a; it.wasteModel += m;
      });
      wasteActual += wa; wasteModel += wm;
      slotApeSum += actual ? Math.abs(p.totalPred - actual) / actual : 0;
      const c = ds.cal.get(d);
      slots.push({
        date: d, slot: s, label: d.slice(5) + ' ' + s.slice(0, 3), predicted: p.totalPred, actual, level: p.level,
        tag: [c.festival, c.promo, c.event].filter(Boolean).join(' + '), wasteActual: wa, wasteModel: wm
      });
    }));

    const n = slots.length;
    return {
      slots, items: Object.values(items), n,
      accuracySlot: n ? 100 - (100 * slotApeSum) / n : 0,
      accuracyItem: itemApeN ? 100 - (100 * itemApeSum) / itemApeN : 0,
      wasteActual, wasteModel,
      hwActual, hwModel, hwSavedPct: hwActual ? (100 * (hwActual - hwModel)) / hwActual : 0,
      wasteSavedPct: wasteActual ? (100 * (wasteActual - wasteModel)) / wasteActual : 0,
      stockouts, prevented, underItems, underUnits,
      fillRate: soldTotal ? (100 * servedTotal) / soldTotal : 0,
      mode: opts.mode || 'learned', policy: opts.policy || CFG.defaultPolicy
    };
  }

  const api = { SLOTS, CFG, POLICIES, buildDataset, fitModel, predictSlot, runBacktest, eventMultiplier, classify, isEventDay };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Engine = api;
})(typeof window !== 'undefined' ? window : globalThis);

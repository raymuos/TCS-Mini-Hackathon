/* Gen AI layer: compact JSON -> Gemini (free tier) -> validated insights. Falls back to local templates. */
(function (root) {
  'use strict';

  const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
  const MULT_BAND = 0.10; // Gemini may nudge the statistical multiplier by at most +/-0.10

  function buildPayload(pred, model) {
    const c = pred.cal;
    return {
      target_date: pred.date,
      time_period: pred.slot,
      calendar_context: {
        day_of_week: c.dow, is_weekend: c.weekend, is_holiday: c.holiday,
        festival_name: c.festival || 'None', promotion: c.promo || 'None', local_event: c.event || 'None'
      },
      slot_baseline_total_orders: Math.round(pred.totalBase),
      overall_slot_average: Math.round(pred.mu),
      statistical_forecast: {
        event_multiplier: Number(pred.detMultiplier.toFixed(2)),
        predicted_total_orders: pred.totalPred,
        demand_vs_slot_average: Number(pred.ratio.toFixed(2)),
        demand_level: pred.level
      },
      historical_event_uplift_pct: {
        holiday: Math.round(model.learned.coef.holiday * 100),
        promotion: Math.round(model.learned.coef.promo * 100),
        local_event: Math.round(model.learned.coef.event * 100)
      },
      items: pred.items.map((r) => ({
        item: r.item, baseline_demand: Number(r.base.toFixed(1)), predicted_demand: r.pred,
        hist_wastage_pct: Number(r.wastagePct.toFixed(1)), stockout_rate_pct: Math.round(r.stockoutPct), prep_time_mins: r.prepTime
      }))
    };
  }

  function buildPrompt(payload) {
    return [
      'You are an AI Kitchen Operations Advisor for a Quick Service Restaurant.',
      'Analyze the aggregated forecast and calendar context for an upcoming service slot.',
      'All numbers were computed by a deterministic engine; do not recompute quantities.',
      '',
      'INPUT JSON:',
      JSON.stringify(payload),
      '',
      'TASKS:',
      '1. Classify demand level ("Low", "Normal", or "High").',
      '2. Give an event demand multiplier. Stay within +/-' + MULT_BAND.toFixed(2) + ' of statistical_forecast.event_multiplier; historical_event_uplift_pct shows what past events actually did.',
      '3. Write an actionable staff alert if a rush or item shortage is expected (else empty string).',
      '4. Give 2-3 short reasoning points that reference the time slot, calendar events and item risks.',
      '5. For each item give shortage_risk, wastage_risk (Low|Medium|High) and a kitchen tip of at most 12 words.',
      '',
      'Respond ONLY with valid JSON of this shape:',
      '{"demand_level":"Low|Normal|High","event_multiplier":1.3,"alert_triggered":true,"staff_alert_message":"string","reasoning":"string","item_recommendations":[{"item":"string","shortage_risk":"Low|Medium|High","wastage_risk":"Low|Medium|High","note":"string"}]}'
    ].join('\n');
  }

  async function callGemini(payload, apiKey, modelName) {
    const model = (modelName || DEFAULT_MODEL).trim();
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(url, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: buildPrompt(payload) }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
        })
      });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { const j = await res.json(); if (j.error && j.error.message) msg += ': ' + j.error.message.slice(0, 160); } catch (e) { /* ignore */ }
        throw new Error(msg);
      }
      const data = await res.json();
      const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
      const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim();
      if (!text) throw new Error('Empty response');
      const json = JSON.parse(text.replace(/^```json\s*|^```\s*|```$/gm, '').trim());
      if (typeof json.reasoning !== 'string' && !Array.isArray(json.reasoning)) throw new Error('Unexpected JSON shape');
      return json;
    } finally { clearTimeout(timer); }
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const riskOk = (v) => ['Low', 'Medium', 'High'].includes(v);

  /* Merge Gemini output into the deterministic prediction. Quantities are always recomputed in JS. */
  function applyGemini(Engine, model, ds, pred, g, opts) {
    let m = Number(g.event_multiplier);
    if (!Number.isFinite(m)) m = pred.detMultiplier;
    m = clamp(m, Math.max(0.8, pred.detMultiplier - MULT_BAND), pred.detMultiplier + MULT_BAND);
    const adj = Engine.predictSlot(model, ds, pred.date, pred.slot, { mode: opts.mode, policy: opts.policy, multiplier: m });
    adj.detMultiplier = pred.detMultiplier; adj.multParts = pred.multParts;
    const notes = {};
    (g.item_recommendations || []).forEach((r) => { if (r && r.item) notes[r.item] = r; });
    adj.items.forEach((r) => { const n = notes[r.item]; if (n && n.note) r.tip = String(n.note).slice(0, 140); });
    const reasoning = Array.isArray(g.reasoning) ? g.reasoning.join('\n') : String(g.reasoning);
    return {
      pred: adj, source: 'gemini', aiLevel: g.demand_level,
      alert: buildAlert(adj, g.alert_triggered ? String(g.staff_alert_message || '') : ''),
      reasoning: splitBullets(reasoning)
    };
  }

  function splitBullets(t) {
    const parts = String(t).split(/\n+|(?<=[.!?])\s+(?=[A-Z•\-*])/).map((s) => s.replace(/^[\s•\-*\d.)]+/, '').trim()).filter(Boolean);
    return parts.length ? parts : [String(t)];
  }

  function buildAlert(pred, aiMessage) {
    const hot = pred.items.filter((r) => r.shortage === 'High');
    let severity = 'green';
    if (pred.level === 'High') severity = 'red';
    else if (hot.length || pred.multParts.length) severity = 'amber';
    let msg = aiMessage;
    if (!msg) {
      if (severity === 'red') msg = 'RUSH EXPECTED in ' + pred.slot + ': ~' + pred.totalPred + ' orders (' + Math.round(pred.ratio * 100) + '% of a typical ' + pred.slot + '). Pre-prep ' + topNames(hot, 3) + ' now.';
      else if (severity === 'amber') msg = 'Watch ' + topNames(hot, 3) + ': these items often sell out in ' + pred.slot + '. Keep prep at the recommended quantity.';
      else msg = 'No rush expected. Prep to the recommended quantities and keep high-wastage items to small batches.';
    }
    return { severity, message: msg };
  }
  const topNames = (rows, n) => rows.slice(0, n).map((r) => r.item).join(', ') || 'key items';

  /* Deterministic offline fallback ("Offline Heuristic Mode"). */
  function fallbackInsights(pred) {
    const c = pred.cal, r = [];
    const ev = pred.multParts.map((p) => p.label + ' (+' + Math.round(p.pct * 100) + '%)');
    r.push(pred.slot + ' on a ' + (c.weekend ? 'weekend ' : 'weekday ') + c.dow + ': baseline ~' + Math.round(pred.totalBase) + ' orders from non-event ' + (c.weekend ? 'weekend' : 'weekday') + ' history.');
    r.push(ev.length ? 'Calendar triggers: ' + ev.join(', ') + ' → x' + pred.multiplier.toFixed(2) + ' multiplier, ~' + pred.totalPred + ' orders (' + Math.round(pred.ratio * 100) + '% of the usual ' + pred.slot + ' average) → ' + pred.level + ' demand.' : 'No holiday, promotion or local event: multiplier x1.00, demand is ' + pred.level + ' (' + Math.round(pred.ratio * 100) + '% of the usual ' + pred.slot + ' average).');
    const hot = pred.items.filter((x) => x.shortage === 'High'), waste = pred.items.filter((x) => x.wastage === 'High');
    if (hot.length) r.push('Shortage risk: ' + topNames(hot, 3) + ' historically sell out in this slot; they carry a larger safety buffer.');
    if (waste.length) r.push('Wastage risk: ' + topNames(waste, 3) + ' have >20% historical waste; prep is kept tight.');
    return { pred, source: 'offline', alert: buildAlert(pred, ''), reasoning: r };
  }

  async function getInsights(Engine, model, ds, pred, cfg) {
    const opts = { mode: cfg.mode, policy: cfg.policy };
    if (!cfg.apiKey) return Object.assign(fallbackInsights(pred), { note: 'No API key set - using offline heuristic.' });
    try {
      const g = await callGemini(buildPayload(pred, model), cfg.apiKey, cfg.model);
      return applyGemini(Engine, model, ds, pred, g, opts);
    } catch (e) {
      return Object.assign(fallbackInsights(pred), { note: 'Gemini unavailable (' + (e.name === 'AbortError' ? 'timeout' : e.message) + ') - using offline heuristic.' });
    }
  }

  const api = { DEFAULT_MODEL, MULT_BAND, buildPayload, buildPrompt, callGemini, applyGemini, fallbackInsights, getInsights, buildAlert };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Insights = api;
})(typeof window !== 'undefined' ? window : globalThis);

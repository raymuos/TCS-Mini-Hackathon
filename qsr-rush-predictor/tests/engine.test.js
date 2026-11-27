// Run: node tests/engine.test.js
const fs = require('fs'), path = require('path');
const Papa = require('../vendor/papaparse.min.js');
const E = require('../engine.js');
const rd = (f) => Papa.parse(fs.readFileSync(path.join(__dirname, '..', 'data', f), 'utf8'), { header: true, skipEmptyLines: true }).data;
const ds = E.buildDataset({ orders: rd('orders.csv'), prep: rd('menu_preparation.csv'), calendar: rd('calendar.csv') });
const model = E.fitModel(ds);
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

console.log('train', ds.trainDates[0], '→', ds.trainDates.at(-1), '| test', ds.testDates[0], '→', ds.testDates.at(-1));
console.log('learned uplift', model.learned.source, JSON.stringify(model.learned.coef));
console.log('slotMu', JSON.stringify(model.slotMu));
Object.values(model.itemStats).forEach((s) => console.log(s.item.padEnd(18), 'waste', s.wastagePct.toFixed(1), 'stockout', s.stockoutPct.toFixed(0), JSON.stringify(s.stockoutBySlot, (k,v)=>typeof v==='number'?Math.round(v):v)));

ok(ds.trainDates.length === 31 && ds.testDates.length === 14, 'split 31 train / 14 test days');
ok(model.items.length === 8, '8 menu items');
const hw = Object.values(model.itemStats).filter((s) => s.highWaste).map((s) => s.item).sort();
ok(JSON.stringify(hw) === JSON.stringify(['Chocolate Brownie', 'Cold Coffee', 'Veg Wrap']), 'high-wastage = ' + hw.join(', '));

for (const [mode, policy] of [['learned', 'plan'], ['learned', 'balanced'], ['learned', 'lean'], ['plan', 'balanced']]) {
  console.log('\n== BACKTEST', mode, policy);
  const b = E.runBacktest(model, ds, { mode, policy });
  console.log(JSON.stringify({ n: b.n, accSlot: b.accuracySlot.toFixed(1), accItem: b.accuracyItem.toFixed(1), wasteActual: b.wasteActual, wasteModel: b.wasteModel, saved: b.wasteSavedPct.toFixed(1), hwSaved: b.hwSavedPct.toFixed(1), stockouts: b.stockouts, prevented: b.prevented, underItems: b.underItems, underUnits: b.underUnits, fill: b.fillRate.toFixed(1) }));
  if (mode === 'learned' && policy==='plan') ok(b.n === 56, '56 backtest slots');
}
for (const [d, s] of [['2026-11-05', 'Evening'], ['2026-11-08', 'Dinner'], ['2026-11-10', 'Lunch'], ['2026-11-03', 'Breakfast']]) {
  const p = E.predictSlot(model, ds, d, s);
  console.log('\n', d, s, 'M=' + p.multiplier.toFixed(2), 'total', p.totalPred, 'mu', p.mu.toFixed(0), p.level, 'rec', p.totalRec, 'top short:', p.topShortage && p.topShortage.item);
  p.items.forEach((r) => console.log('  ', r.item.padEnd(18), r.pred, '→', r.rec, r.shortage, r.wastage, '|', r.tip));
}
const dn = E.predictSlot(model, ds, '2026-11-08', 'Dinner'), q = E.predictSlot(model, ds, '2026-11-05', 'Evening');
ok(dn.level === 'High', 'Diwali dinner = High');
ok(dn.totalPred > q.totalPred, 'Diwali dinner > quiet weekday evening');
process.exit(fails ? 1 : 0);

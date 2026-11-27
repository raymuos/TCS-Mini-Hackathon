// Regenerates sample-data.js (embedded CSVs so "Load Sample Dataset" works even from file://)
const fs = require('fs'), path = require('path');
const d = path.join(__dirname, '..', 'data');
const rd = (f) => fs.readFileSync(path.join(d, f), 'utf8');
const out = 'window.SAMPLE_DATA = ' + JSON.stringify({ orders: rd('orders.csv'), prep: rd('menu_preparation.csv'), calendar: rd('calendar.csv') }) + ';\n';
fs.writeFileSync(path.join(__dirname, '..', 'sample-data.js'), out);
console.log('sample-data.js written (' + Math.round(out.length / 1024) + ' KB)');

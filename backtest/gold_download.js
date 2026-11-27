// gold_download.js — 1m candles for gold from Binance USDT-M futures (PAXG, XAU)
// Usage: node gold_download.js [months=12]   -> data_gold/<SYMBOL>.bin
const fs = require('fs');
const AdmZip = require('adm-zip');
const MONTHS = Number(process.argv[2] || 12);
const SYMBOLS = ['PAXGUSDT', 'XAUUSDT'];
const BASE = 'https://data.binance.vision/data/futures/um';
const OUT = 'data_gold';
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getZip(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch { await sleep(1500 * (i + 1)); }
  }
  return null;
}
function parseZip(buf) {
  const text = new AdmZip(buf).getEntries()[0].getData().toString('utf8'), rows = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('open_time')) continue;
    const p = line.split(',');
    rows.push([+p[0], +p[1], +p[2], +p[3], +p[4]]);
  }
  return rows;
}
const months = (() => { const o = [], d = new Date(); for (let i = MONTHS; i >= 1; i--) o.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7)); return o; })();
const days = (() => { const o = [], n = new Date(); for (let d = 1; d < n.getUTCDate(); d++) o.push(new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), d)).toISOString().slice(0, 10)); return o; })();

(async () => {
  for (const sym of SYMBOLS) {
    let rows = [];
    for (const m of months) { const z = await getZip(`${BASE}/monthly/klines/${sym}/1m/${sym}-1m-${m}.zip`); if (z) rows.push(...parseZip(z)); }
    for (const d of days) { const z = await getZip(`${BASE}/daily/klines/${sym}/1m/${sym}-1m-${d}.zip`); if (z) rows.push(...parseZip(z)); }
    if (!rows.length) { console.log(sym, 'not found'); continue; }
    rows.sort((a, b) => a[0] - b[0]);
    const buf = Buffer.alloc(rows.length * 40); // float64 x5 (gold needs full precision)
    rows.forEach((r, i) => r.forEach((v, k) => buf.writeDoubleLE(v, i * 40 + k * 8)));
    fs.writeFileSync(`${OUT}/${sym}.bin`, buf);
    console.log(sym, rows.length, 'candles', new Date(rows[0][0]).toISOString().slice(0, 10), '->', new Date(rows.at(-1)[0]).toISOString().slice(0, 10));
  }
  console.log('done. Now run: node gold_backtest.js');
})();

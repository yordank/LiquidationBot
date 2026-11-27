// download.js — downloads Binance USDT-M futures 1m candles from data.binance.vision
// and saves them as compact binary files in ./data_1m/<COIN>.bin
// Usage: node download.js [months=12]
const fs = require('fs');
const AdmZip = require('adm-zip');

const MONTHS = Number(process.argv[2] || 12);
const SYMBOLS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'LINK', 'SUI', 'AVAX', 'LTC', 'AAVE', 'NEAR', 'ENA',
  'UNI', 'TAO', 'WLD', 'ZEC', 'HYPE', 'FARTCOIN', '1000PEPE', 'TRUMP', 'PUMP', 'INJ', 'FET', 'TIA', 'OP', 'ARB', 'APT', 'SEI',
  'ONDO', 'JUP', 'WIF', 'POPCAT', 'kBONK', 'CRV', 'LDO', 'DOT', 'TON', 'VIRTUAL'];
const BASE = 'https://data.binance.vision/data/futures/um';
const OUT = 'data_1m';
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getZip(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { await sleep(1500 * (i + 1)); }
  }
  return null;
}
function parseZip(buf) {
  const zip = new AdmZip(buf);
  const text = zip.getEntries()[0].getData().toString('utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('open_time')) continue;
    const p = line.split(',');
    rows.push([+p[0], +p[1], +p[2], +p[3], +p[4]]);
  }
  return rows;
}
function monthsBack(n) {
  const out = [], d = new Date();
  d.setUTCDate(1);
  for (let i = n; i >= 1; i--) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(x.toISOString().slice(0, 7));
  }
  return out;
}
function daysThisMonth() {
  const out = [], now = new Date();
  for (let day = 1; day < now.getUTCDate(); day++)
    out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day)).toISOString().slice(0, 10));
  return out;
}
function save(coin, rows) { // [t float64][o h l c float32] = 24 bytes/row
  rows.sort((a, b) => a[0] - b[0]);
  const buf = Buffer.alloc(rows.length * 24);
  rows.forEach((r, i) => {
    buf.writeDoubleLE(r[0], i * 24);
    for (let k = 0; k < 4; k++) buf.writeFloatLE(r[k + 1], i * 24 + 8 + k * 4);
  });
  fs.writeFileSync(`${OUT}/${coin}.bin`, buf);
}

(async () => {
  const months = monthsBack(MONTHS), days = daysThisMonth();
  for (const coin of SYMBOLS) {
    const sym = (coin.startsWith('k') ? '1000' + coin.slice(1) : coin) + 'USDT';
    if (fs.existsSync(`${OUT}/${coin}.bin`)) { console.log(coin, 'exists, skip'); continue; }
    let rows = [];
    for (const m of months) {
      const z = await getZip(`${BASE}/monthly/klines/${sym}/1m/${sym}-1m-${m}.zip`);
      if (z) rows.push(...parseZip(z));
    }
    for (const d of days) {
      const z = await getZip(`${BASE}/daily/klines/${sym}/1m/${sym}-1m-${d}.zip`);
      if (z) rows.push(...parseZip(z));
    }
    if (!rows.length) { console.log(coin, 'not found on Binance futures'); continue; }
    save(coin, rows);
    console.log(coin, rows.length, 'candles', new Date(rows[0][0]).toISOString().slice(0, 10), '->', new Date(rows.at(-1)[0]).toISOString().slice(0, 10));
  }
  console.log('done. Now run: node backtest.js');
})();

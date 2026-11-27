# LiquidationBot

Бот за Hyperliquid, който изкупува ликвидационни каскади: при рязко падане (или покачване) слага стълбица от лимит поръчки и излиза при отскока.

## Стратегия (вариант B)
- **Сигнал:** цената падне 5% под най-високата за последните 30 мин. (или скочи 5% над най-ниската)
- **Стълбица:** 5 лимит поръчки на −6%, −7%, −8%, −9%, −10% от върха, всяка ×1.5 по-голяма (общо `LADDER_USD`)
- **Изход:** TP +4% от средната цена, стоп −15%, затваряне след 4 часа; неизпълнените нива се махат след 60 мин.
- **Огледално при покачване** (шорт), максимум 5 стълбици едновременно, пауза 60 мин. на монета

## Бектест (Binance 1m, 40 монети, ноем. 2025 – ноем. 2026, $300/стълбица, 5 едновременно)
С реалистично изпълнение (цената трябва да мине 0.2% през нивото): **+$494/година**, на плюс и в двете половини, 11 от 13 месеца печеливши, най-голям спад −$139.
Това е бектест, не гаранция. Цените са от Binance, а ботът търгува в Hyperliquid.

## Старт
```bash
npm install
cp .env.example .env        # Windows: copy .env.example .env
npm start
```
По подразбиране е в **paper режим** (`DRY_RUN=true`): само симулира и записва в `trades.csv`.
Първите 30 минути няма сигнали, защото ботът трупа история.

24/7 на сървър:
```bash
npm i -g pm2
pm2 start liqbot.mjs --name liqbot && pm2 save
```

## Railway
1. railway.com → **New Project → Deploy from GitHub repo** → `LiquidationBot`
2. **Variables** (вместо `.env`): `DRY_RUN=true`, `DATA_DIR=/data`, `HTTP_TOKEN=<парола>`, по желание `TG_TOKEN`, `TG_CHAT`
3. **Volume:** десен клик върху услугата → **Attach Volume** → mount path `/data` (иначе `trades.csv` се губи при рестарт)
4. **Settings → Networking → Generate Domain**
5. Статус: `https://<домейн>/?token=<парола>`, сваляне на сделките: `https://<домейн>/trades.csv?token=<парола>`

Railway пуска `node liqbot.mjs` и го рестартира автоматично при срив (`railway.json`).

## Live
- `DRY_RUN=false`
- `PRIVATE_KEY` = ключ на **agent (API) wallet** (не главният ключ), `ACCOUNT_ADDRESS` = главният адрес
- `LADDER_USD` минимум ~150 (всяко ниво ≥ $10). Препоръка: $300 стълбица → сметка ~$1 500
- Само основният dex (без `xyz:`)

## Бектест
```bash
npm run download     # 1m свещи от Binance за 12 месеца (~400 MB)
npm run backtest     # основен тест + 162 комбинации параметри
npm run backtest2    # реалистични изпълнения (буфер 0.1–0.5%) и варианти
```

## Злато (отделен тест)
```bash
npm run gold:download   # PAXG и XAU фючърси от Binance, 1m, 12 месеца
npm run gold:backtest   # прагове 0.5–1.5% вместо 5%, 384 комбинации -> results_gold.txt
```

## Файлове
| Файл | Какво е |
|---|---|
| `liqbot.mjs` | ботът |
| `.env.example` | настройки (копирай като `.env`) |
| `backtest/download.js` | сваля данни от data.binance.vision |
| `backtest/backtest.js` | бектест + търсене на параметри |
| `backtest/backtest2.js` | тест с реалистично изпълнение |

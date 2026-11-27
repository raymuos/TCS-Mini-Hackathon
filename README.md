# QSR Order Rush Predictor (hackathon prototype)

Browser-only app: no backend, no build step, no logins. Open `index.html`.

## Run
- Double-click `index.html` (works from `file://`; sample data is embedded), **or**
- `python3 -m http.server 8000` and open http://localhost:8000
- Optional: paste a free Gemini API key (https://aistudio.google.com) in the top bar and press **Predict & Analyze**.
  Without a key, or if the call fails, the app runs in **Offline Heuristic Mode** (same numbers, templated reasoning).

## How it works
| Layer | File | What it does |
|---|---|---|
| Statistical engine | `engine.js` | Joins the 3 CSVs, baseline by (time period, weekend), event uplift, Low/Normal/High, prep quantities, risk badges, 56-slot backtest |
| Gen AI layer | `insights.js` | Sends a compact aggregated JSON (never raw CSVs) to Gemini; validates the reply; falls back offline |
| UI | `index.html`, `app.js` | Control bar, alert banner, KPIs, prep table, AI reasoning, wastage chart, backtest charts |
| Vendored libs | `vendor/` | PapaParse 5.4.1, Chart.js 4.4.1 (so it works offline) |

Gemini may nudge the statistical event multiplier by at most ±0.10 and writes the alert, reasoning and kitchen tips. **All quantities are computed in JavaScript.**

## Architecture
![alt text](image.png)

## Using your own CSVs
Use the upload buttons (same headers as `data/*.csv`). The last 14 calendar days are held out as the test set.
To change the embedded sample: replace `data/*.csv`, then `node scripts/build-sample-data.js`.

## Tests
`node tests/engine.test.js` runs the engine on the real CSVs (split, watchlist items, 56-slot backtest, Diwali = High).

## Key design decisions
- Baseline uses **non-event** training days so festivals don't inflate it.
- Event uplift is **learned from October** (holiday ≈ +19%, promo ≈ +5%, local event ≈ +6%). The plan's fixed +15/20/35/60% is a dropdown option; it over-predicts on this data (slot accuracy 86.9% vs 91.3%).
- Demand level compares against the average of the **same time period** (a Breakfast would otherwise always read "Low").
- Buffer policies: `Plan as specified (2/5/12%)`, `Balanced (2/3/8%, default)`, `Lean (0/2/5%)`. With the plan's literal buffers the backtest shows more total waste (-11%) because 5 of 8 items sell out often and get a 12% buffer; Balanced is the default for a better waste/service trade-off. Both are one click apart.
- Model name defaults to `gemini-3.5-flash-lite` and is editable in the UI.

## Known limits (prototype)
- `quantity_sold` is capped by `quantity_prepared`, so true demand on sell-out days is unobserved; accuracy is measured against sold units and shortages prevented is a proxy.
- Daily patterns beyond weekend/weekday (e.g. Mon vs Fri) and per-channel forecasts are not modelled.
- Test split is fixed to the last 14 dates in the data.

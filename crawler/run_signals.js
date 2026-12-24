// 給 crawler/signal_only.py、chart_signals.py 用：在 Node 裡執行網站同一份 assets/signals.js，規則只寫一次，不會兩邊不一致
// 用法：node run_signals.js < {market, bull, records} JSON；輸出 [{ signals: [{ id, side, why }], undecided, bullUndecided }]，順序同 records
const fs = require("fs");
const path = require("path");
global.window = {};
require(path.join(__dirname, "..", "assets", "signals.js"));
const { market, bull, records } = JSON.parse(fs.readFileSync(0, "utf8"));
const S = window.Signals;
S.setMarket(market);
S.setBull(bull);
process.stdout.write(JSON.stringify(records.map((r) => ({
  signals: S.evaluate(r).map(({ id, side, why }) => ({ id, side, why })), undecided: S.undecided(r), bullUndecided: S.bullUndecided(r),
}))));

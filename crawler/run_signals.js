// 給 crawler/signal_only.py 用：在 Node 裡執行網站同一份 assets/signals.js，規則只寫一次，不會兩邊不一致
// 用法：node run_signals.js < {market, records} JSON；輸出 [{ signals: [{ id, side }], undecided }]，順序同 records
const fs = require("fs");
const path = require("path");
global.window = {};
require(path.join(__dirname, "..", "assets", "signals.js"));
const { market, records } = JSON.parse(fs.readFileSync(0, "utf8"));
const S = window.Signals;
S.setMarket(market);
process.stdout.write(JSON.stringify(records.map((r) => ({
  signals: S.evaluate(r).map(({ id, side }) => ({ id, side })), undecided: S.undecided(r),
}))));

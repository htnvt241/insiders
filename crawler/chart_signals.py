"""
產生 data/chart_signals/代號.json：「股價 vs 內部人買賣圖」各月的多空信號（爬蟲有完整申報表的公司）

  { "full": 申報表是否從圖表的第一個月（或上市櫃當月）就齊全,
    "shares": 過去各月已發行股數，同 data/shares.json 的一列（個股查詢看舊月份時用）,
    "months": { "11511": [["cluster_sell", "8 個家族淨賣出…"], ...] },     # 信號代號與原因；名稱、顏色由網頁的 signals.js 決定
    "lack":   { "11501": ["big_net_sell", "revenue"] } }                    # 缺資料而無法判斷的信號，不能當成沒有信號

信號由 crawler/run_signals.js 執行網站同一份 assets/signals.js 判斷（需要 Node），和總表的規則一致：
- 均價、已發行股數：總表月份用 data/market.json 已固定的數字；更早的月份用 data/history 的均價、data/shares.json 當月底的股數
- 營收與跌幅：data/bull.json
只讀手上的檔案、不連網路；要在 history.py、market.py、bull.py 之後執行。每次整個重算，規則改了會自動跟上。

用法：python crawler/chart_signals.py
"""
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from history import FILING_DIRS, MONTHS, TW, idx_of, read_filings, roc_dt_key, roc_key, w_key  # noqa: E402
from signal_only import to_record  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT_DIR = DATA / "chart_signals"


def load(path: Path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def shares_at(changes: list, key: str):
    """changes = [[月份, 股數], ...]（只記有變動的月份），取 key 當月有效的股數；還沒上市櫃的月份是 None"""
    n = None
    for k, v in changes:
        if k > key:
            break
        n = v
    return n


def main():
    now = datetime.now(TW)
    start_i = idx_of(now.year, now.month) - MONTHS
    latest: dict[tuple, dict] = {}                       # 同一公司同一資料月份取最後公告的
    for folder in FILING_DIRS:
        for path in sorted(folder.glob("*.json*")):
            for f in read_filings(path):
                k = (f["co_id"], f"{f['data_year']}{f['data_month']:02d}")
                if k[1] >= roc_key(start_i) and (k not in latest or roc_dt_key(f["announce_time"]) > roc_dt_key(latest[k]["announce_time"])):
                    latest[k] = f
    if not latest:
        raise RuntimeError("沒有申報表")

    market, shares = load(DATA / "market.json", {"months": {}}), load(DATA / "shares.json", {"rows": {}})
    prices, by_co = {}, {}
    for co, mk in latest:
        by_co.setdefault(co, []).append(mk)
    for co, keys in by_co.items():
        prices[co] = load(DATA / "history" / f"{co}.json", {}).get("prices", {})
        for mk in keys:
            row = market["months"].setdefault(mk, {}).setdefault(co, [None, None])
            avg = (prices[co].get(f"{int(mk[:-2]) + 1911}{mk[-2:]}") or {}).get("a")
            # 不用最新股數代替過去的：增資、減資過的公司會算錯比例
            market["months"][mk][co] = [row[0] or avg, row[1] or shares_at(shares["rows"].get(co, []), mk)]
    market["shares"] = {}

    # 多方信號的營收與跌幅：data/bull.json 沒有的月份（例如剛加入成交量名單的公司的舊月份），
    # 用 stock_data.py 替名單外公司算好的同一套數字（data/stock/代號.json）
    bull = load(DATA / "bull.json", {})
    bull_months = bull.setdefault("months", {})
    for co in by_co:
        for mk, row in load(DATA / "stock" / f"{co}.json", {}).get("bull", {}).items():
            bull_months.setdefault(mk, {}).setdefault(co, row)

    items = sorted(latest.items())
    out = {co: {"full": False, "shares": shares["rows"].get(co, []), "months": {}, "lack": {}} for co in sorted(by_co)}
    for n in range(0, len(items), 5000):                 # 分批，避免一次佔用太多記憶體
        part = items[n:n + 5000]
        res = json.loads(subprocess.run(["node", str(Path(__file__).with_name("run_signals.js"))],
                                        input=json.dumps({"market": market, "bull": bull,
                                                          "records": [to_record(f) for _, f in part]}),
                                        capture_output=True, text=True, encoding="utf-8", check=True).stdout)
        for ((co, mk), _), x in zip(part, res):
            if x["signals"]:
                out[co]["months"][mk] = [[s["id"], s["why"]] for s in x["signals"]]
            lack = [k for k, on in (("big_net_sell", x["undecided"]), ("revenue", x["bullUndecided"])) if on]
            if lack:
                out[co]["lack"][mk] = lack

    for co, keys in by_co.items():
        # 第一個有股價的月份；圖表範圍的第一個月可能還沒有申報表，所以從第二個月看起
        first = next((roc_key(i) for i in range(start_i + 1, start_i + MONTHS)
                      if (prices[co].get(w_key(i)) or {}).get("c")), None)
        out[co]["full"] = bool(first) and min(keys) <= first

    OUT_DIR.mkdir(exist_ok=True)
    changed = 0
    for co, v in out.items():
        path, text = OUT_DIR / f"{co}.json", json.dumps(v, ensure_ascii=False, separators=(",", ":"))
        if not path.exists() or path.read_text(encoding="utf-8") != text:
            path.write_text(text, encoding="utf-8")
            changed += 1
    count = lambda key: sum(len(v[key]) for v in out.values())
    print(f"圖表信號：{len(out)} 家、{len(items)} 份申報表，有信號 {count('months')} 個月份、無法判斷 {count('lack')} 個；"
          f"申報表不齊全 {sum(not v['full'] for v in out.values())} 家；更新 {changed} 個檔案")


if __name__ == "__main__":
    main()

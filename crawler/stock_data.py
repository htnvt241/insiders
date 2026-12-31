"""
「股價 vs 內部人買賣圖」各月多空信號需要、但申報表裡沒有的資料。只在 .github/workflows/stock-data.yml（半夜）執行，
不和爬蟲排在一起，失敗或變慢都不影響總表。

  data/shares.json      過去每個月底的已發行股數（所有上市櫃公司），只記有變動的月份
    { "from": "11012", "to": "11511", "rows": { "2330": [["11012", 25930380458], ["11302", ...], ...] } }

  data/stock/代號.json   沒有預先算好信號的公司（主要是成交量名單外的），由網頁當場判斷信號時讀取
    { "to": 股價跌幅已算到哪個資料月份,
      "shares": 同上的 rows 一列,
      "bull": { "11511": [短期年增率, 長期年增率, 創12個月新高 1/0, 最大跌幅, 上個月的短期年增率], ... } }     # 和 data/bull.json 同一套算法

- 已發行股數：證交所、櫃買中心「外資及陸資持股統計」每日表裡的發行股數，取每月最後一個交易日
- 月營收：公開倉庫 htnvt241/tw-stock-data（跨倉庫依賴，檢查規則見 bull.py 的 Revenue）
- 股價跌幅：Yahoo 還原股價；抓不到的公司跌幅留空，下次再試
- 任何來源抓不到或筆數異常：舊資料保留，最後以失敗結束（GitHub 會寄信通知）

用法：python crawler/stock_data.py [--only 3008,2207]
"""
import argparse
import json
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bull import KEEP_FRESH, TW, Revenue, fetch_adjusted, max_drop, roc_key  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SHARES = DATA / "shares.json"
STOCK_DIR = DATA / "stock"
MONTHS = 60                     # 和圖表相同：本月往前 60 個月
SOURCES = {                     # 市場: (網址, 代號欄位, 股數欄位, 最少應有幾家)
    "上市": ("https://www.twse.com.tw/rwd/zh/fund/MI_QFIIS?date={0:%Y%m%d}&selectType=ALLBUT0999&response=json",
           "證券代號", "發行股數", 900),
    "上櫃": ("https://www.tpex.org.tw/www/zh-tw/insti/qfii?date={0:%Y}/{0:%m}/{0:%d}&response=json",
           "代號", "發行股數(A)", 700),
}


def load(path: Path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def dump(path: Path, obj) -> bool:
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    if path.exists() and path.read_text(encoding="utf-8") == text:
        return False
    path.write_text(text, encoding="utf-8")
    return True


# ── 已發行股數 ───────────────────────────────────────────────────────────
def get_json(url: str):
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8-sig"))
        except Exception:
            if attempt == 3:
                raise
            time.sleep(15 * (attempt + 1))


def month_end_shares(market: str, i: int) -> dict[str, int]:
    """某市場在 i 月最後一個交易日的 {代號: 已發行股數}"""
    url, code_f, share_f, least = SOURCES[market]
    first = datetime((i + 1) // 12, (i + 1) % 12 + 1, 1)
    for back in range(1, 16):                               # 從月底往前找有資料的日子（農曆年可能連休十多天）
        day = first - timedelta(days=back)
        if day.weekday() >= 5:
            continue
        j = get_json(url.format(day))
        table = (j.get("tables") or [j])[0]                 # 櫃買中心多包一層 tables
        rows, fields = table.get("data") or [], table.get("fields") or []
        time.sleep(3)
        if not rows:
            continue
        if j.get("date") and j["date"] != f"{day:%Y%m%d}":
            raise RuntimeError(f"{market} {day:%Y/%m/%d} 回傳的日期不對：{j['date']}")
        if code_f not in fields or share_f not in fields:
            raise RuntimeError(f"{market}外資持股統計的欄位改了：{fields}")
        c, s = fields.index(code_f), fields.index(share_f)
        out = {}
        for r in rows:
            n = str(r[s]).replace(",", "").strip()
            if n.isdigit() and int(n) > 0:
                out[str(r[c]).strip()] = int(n)
        if len(out) < least:
            raise RuntimeError(f"{market} {day:%Y/%m/%d} 已發行股數筆數異常：{len(out)}")
        return out
    raise RuntimeError(f"{market} {roc_key(i)} 月底往前 15 天都沒有資料")


def index_of(key: str) -> int:                              # "11511" → 西元年 × 12 + 月 − 1
    return (int(key[:-2]) + 1911) * 12 + int(key[-2:]) - 1


def update_shares(start: int, last: int) -> dict:
    """補到上個月；每完成一個月就存檔，中途失敗下次從斷的地方接著做"""
    known = set(load(DATA / "market.json", {}).get("shares", {}))       # 現在的上市櫃公司（外資統計還有 ETF 等，不需要）
    if len(known) < 1500:
        raise RuntimeError(f"data/market.json 的公司家數異常：{len(known)}")
    old = load(SHARES, {})
    rows = {co: [list(x) for x in v] for co, v in old.get("rows", {}).items()}
    for i in range(index_of(old["to"]) + 1 if old else start, last + 1):
        got = {**month_end_shares("上櫃", i), **month_end_shares("上市", i)}
        for co, n in got.items():
            if co in known and (co not in rows or rows[co][-1][1] != n):
                rows.setdefault(co, []).append([roc_key(i), n])
        old = {"from": old.get("from", roc_key(i)), "to": roc_key(i), "rows": dict(sorted(rows.items()))}
        dump(SHARES, old)
        print(f"已發行股數 {roc_key(i)}：{sum(co in known for co in got)} 家", flush=True)
    return old


# ── 名單外公司的營收與跌幅 ───────────────────────────────────────────────
def covered() -> set[str]:
    """data/chart_signals 已有完整 5 年信號的公司，不用另外準備"""
    return {p.stem for p in (DATA / "chart_signals").glob("*.json") if load(p, {}).get("full")}


def update_stocks(cos: dict[str, str], shares: dict, start: int, last: int) -> list[str]:
    STOCK_DIR.mkdir(exist_ok=True)
    revenue = Revenue(datetime.now(TW))
    window = range(start, last + 1)
    files = {co: load(STOCK_DIR / f"{co}.json", {}) for co in cos}
    need = {co: max(start, index_of(f["to"]) + 1) if f.get("to") else start for co, f in files.items()}
    todo = {co: i for co, i in need.items() if i <= last}
    prices, days = {}, []
    if todo:
        days = sorted(fetch_adjusted("2330", "上市", min(todo.values())))     # 用台積電的交易日當全市場交易日
        if len(days) < 60:
            raise RuntimeError("抓不到台積電股價，無法判斷交易日")
        with ThreadPoolExecutor(4) as ex:
            prices = dict(zip(todo, ex.map(lambda co: fetch_adjusted(co, cos[co], todo[co]), todo)))
    failed, changed = [], 0
    for co, f in files.items():
        bull = {}
        for i in window:
            k = roc_key(i)
            prev = f.get("bull", {}).get(k) or [None] * 5
            row = list(prev) + [None] * (5 - len(prev))
            if None in prev[:3] or i > last - KEEP_FRESH:               # 公司可能更正最近的營收；更舊的固定不變
                new = [revenue.growth(co, i, 3), revenue.growth(co, i, 12), revenue.new_high(co, i)]
                row[:3] = [n if n is not None else p for n, p in zip(new, prev)]
            if co in todo and i >= todo[co] and prices[co]:
                row[3] = max_drop(prices[co], days, i)
            if row[4] is None or i > last - KEEP_FRESH:
                before = revenue.growth(co, i - 1, 3)
                row[4] = before if before is not None else row[4]
            if any(v is not None for v in row[:4]):
                bull[k] = row
        to = f.get("to")
        if co in todo:
            if prices[co]:
                to = roc_key(last)
            else:
                failed.append(co)
        changed += dump(STOCK_DIR / f"{co}.json", {"to": to, "shares": shares["rows"].get(co, []), "bull": bull})
    print(f"名單外公司 {len(cos)} 家：抓股價 {len(todo)} 家（失敗 {len(failed)} 家 {failed[:20]}），更新 {changed} 個檔案")
    return failed if len(failed) > max(20, len(todo) * 0.05) else []


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="只處理這些公司的營收與跌幅（逗號分隔），測試用")
    args = ap.parse_args()
    now = datetime.now(TW)
    last = now.year * 12 + now.month - 2                                # 上個月：最後一個完整的月份
    start = last + 1 - MONTHS
    errors = []
    shares = load(SHARES, {"rows": {}})
    try:
        shares = update_shares(start, last)
    except Exception as ex:
        errors.append(f"已發行股數：{ex}")
        shares = load(SHARES, shares)                                   # 已完成的月份先用
    try:
        done = covered()
        cos = {c[0]: c[2] for c in load(DATA / "companies.json", []) if "金融" not in c[3] and c[0] not in done}
        if args.only:
            cos = {k: v for k, v in cos.items() if k in args.only.split(",")}
        failed = update_stocks(cos, shares, start, last)
        if failed:
            errors.append(f"太多公司抓不到股價：{len(failed)} 家")
    except Exception as ex:
        errors.append(f"營收與跌幅：{ex}")
    for e in errors:
        print("失敗：" + e)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())

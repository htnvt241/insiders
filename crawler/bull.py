"""
產生 data/bull.json：多方信號「逆勢買＋營收回溫」「營收新高＋買進」需要、但申報表裡沒有的資料

  {
    "updated": "2026/12/23 11:40",
    "revenue_month": "202611",                     # 月營收已齊全到哪個月（西元）
    "months": { "11511": { "2330": [短期年增率, 長期年增率, 創12個月新高 1/0, 最大跌幅, 上個月的短期年增率], ... } }
  }

只列全公司自有股數(集中) 淨買 ≥ 1 張的公司（兩個信號都要求淨買）。還沒公布或算不出來的項目是 null，不會當成「不符合」。
- 短期年增率：近 3 個月營收合計 ÷ 去年同期合計 − 1；長期年增率：近 12 個月（0.25 = 25%）
- 上個月的短期年增率：只用來在說明文字加註「短期比上個月下降」，不影響信號
- 最大跌幅：當月每天的收盤價，和「月初往前 60 個交易日起、到當天為止」的最高收盤價相比，取跌最多的一天（−0.2 = 跌 20%）

⚠️ 跨倉庫依賴：月營收來自公開倉庫 htnvt241/tw-stock-data 的 data/revenue/（格式見那邊的 README）。
   抓不到、單位或欄位不同、資料太舊時，保留舊的 bull.json 並以失敗結束（GitHub 會寄信），不會當成沒有信號。
股價用 Yahoo Finance 還原股價（除權息不會被當成下跌），每家公司每個月份只在第一次需要時抓。

用法：python crawler/bull.py           （在 crawl.yml、history.yml 裡排在 signal_only.py 之前）
      STOCK_DATA_DIR=路徑 可改讀本機的 tw-stock-data
"""
import bisect
import json
import os
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from insider_parser import couple_duplicates, merge_persons  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "bull.json"
TW = timezone(timedelta(hours=8))
REVENUE_URL = "https://raw.githubusercontent.com/htnvt241/tw-stock-data/main/data/revenue/"
MIN_COMPANIES = 1500        # 齊全的月份至少應有幾家（目前約 2,000）
NET_BUY = 1000              # 和 assets/signals.js 的 NET_BUY_SHARES 相同
KEEP_FRESH = 2              # 最近幾個資料月份每次重算營收（公司可能更正）；更舊的固定不變


# ── 月份：一律用「西元年 × 12 + 月 − 1」計算 ─────────────────────────────
def w_key(i: int) -> str:
    return f"{i // 12}{i % 12 + 1:02d}"


def roc_key(i: int) -> str:
    return f"{i // 12 - 1911}{i % 12 + 1:02d}"


# ── 月營收 ───────────────────────────────────────────────────────────────
def read_revenue(name: str):
    folder = os.environ.get("STOCK_DATA_DIR")
    if folder:
        path = Path(folder) / "data" / "revenue" / name
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    for attempt in range(4):
        try:
            req = urllib.request.Request(REVENUE_URL + name, headers={"User-Agent": "Mozilla/5.0"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
        except urllib.error.HTTPError as ex:
            if ex.code == 404:
                return None
            err = ex
        except Exception as ex:
            err = ex
        time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"讀不到 tw-stock-data 的 {name}：{err}")


class Revenue:
    def __init__(self, now: datetime):
        index = read_revenue("index.json")
        if not index or "latest_complete" not in index:
            raise RuntimeError("tw-stock-data 的 data/revenue/index.json 不存在或沒有 latest_complete")
        self.latest = index["latest_complete"]
        # 上個月的營收 10 日前要公布（遇假日順延）；過了 17 日還沒齊全就是共用資料沒更新
        i = now.year * 12 + now.month - 1
        expect = w_key(i - 1 if now.day >= 17 else i - 2)
        if self.latest < expect:
            raise RuntimeError(f"tw-stock-data 的月營收太舊：只齊全到 {self.latest}，應該至少到 {expect}")
        self.months: dict[int, dict | None] = {}

    def rows(self, i: int) -> dict | None:
        """整個月份的 {代號: [當月營收, 去年當月營收]}；還沒公布的月份是 None"""
        if i not in self.months:
            k = w_key(i)
            j = read_revenue(f"{k}.json")
            if j is None:
                if k <= self.latest:
                    raise RuntimeError(f"tw-stock-data 缺少 {k} 的月營收")
            elif j.get("month") != k or j.get("unit") != "千元" or j.get("fields") != ["當月營收", "去年當月營收"]:
                raise RuntimeError(f"tw-stock-data {k} 的格式改了：{ {x: j.get(x) for x in ('month', 'unit', 'fields')} }")
            elif k <= self.latest and len(j["rows"]) < MIN_COMPANIES:
                raise RuntimeError(f"tw-stock-data {k} 只有 {len(j['rows'])} 家，筆數異常")
            self.months[i] = j["rows"] if j else None
        return self.months[i]

    def one(self, co: str, i: int):
        v = (self.rows(i) or {}).get(co)
        return v if v and v[0] is not None else None

    def growth(self, co: str, i: int, n: int):
        """近 n 個月合計 ÷ 去年同期合計 − 1；去年同期用同一列的「去年當月營收」"""
        vs = [self.one(co, i - t) for t in range(n)]
        if any(v is None or v[1] is None for v in vs):
            return None
        now, last = sum(v[0] for v in vs), sum(v[1] for v in vs)
        return round(now / last - 1, 5) if last > 0 and now >= 0 else None

    def new_high(self, co: str, i: int):
        vs = [self.one(co, i - t) for t in range(12)]
        return None if any(v is None for v in vs) else int(vs[0][0] > max(v[0] for v in vs[1:]))


# ── 股價 ─────────────────────────────────────────────────────────────────
def fetch_adjusted(co: str, market: str, from_i: int) -> dict[str, float]:
    """Yahoo 每日還原收盤價 {"2026-11-03": 123.4}，從 from_i 月往前多抓 5 個月（足夠 60 個交易日）"""
    s = from_i - 5
    p1 = int(datetime(s // 12, s % 12 + 1, 1, tzinfo=TW).timestamp())
    err = None
    for suffix in ((".TW", ".TWO") if market == "上市" else (".TWO", ".TW")):
        for attempt in range(3):
            url = (f"https://query{attempt % 2 + 1}.finance.yahoo.com/v8/finance/chart/{co}{suffix}"
                   f"?period1={p1}&period2={int(time.time())}&interval=1d&includeAdjustedClose=true")
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
                r = json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))["chart"]["result"][0]
                adj = r["indicators"]["adjclose"][0].get("adjclose") or []
                got = {datetime.fromtimestamp(t, TW).strftime("%Y-%m-%d"): v
                       for t, v in zip(r.get("timestamp") or [], adj) if v}
                if len(got) > 40:
                    return got
                break                                        # 代號在這個市場沒有資料，換另一個
            except urllib.error.HTTPError as ex:
                err = ex
                if ex.code == 404:
                    break
            except Exception as ex:
                err = ex
            time.sleep(3 * (attempt + 1))
    print(f"{co} 抓不到 Yahoo 股價：{err or '沒有資料'}")
    return {}


def max_drop(px: dict[str, float], days: list[str], i: int):
    """當月最大跌幅；days = 全市場交易日。缺太多天、或有超過漲跌幅限制的跳動（股價沒還原好）時回傳 None"""
    ym = f"{i // 12}-{i % 12 + 1:02d}"
    a, b = bisect.bisect_left(days, ym), bisect.bisect_left(days, ym + "-99")
    if a < 60 or a == b:
        return None
    window = [px.get(d) for d in days[a - 60:b]]
    if sum(v is None for v in window) > 10:
        return None
    last = None
    for n, v in enumerate(window):
        if v:
            if last and not 0.894 ** (n - last[0]) < v / last[1] < 1.106 ** (n - last[0]):
                return None
            last = (n, v)
    high, worst = 0.0, 0.0
    for n, v in enumerate(window):
        high = max(high, v or 0)
        if n >= 60 and v:
            worst = min(worst, v / high - 1)
    return round(worst, 5)


# ── 主程式 ───────────────────────────────────────────────────────────────
def net_buy(rows: list[dict]) -> int:
    persons = merge_persons([r for r in rows if r["kind"] == "普通股"])
    drop = couple_duplicates(persons)
    return sum(p["inc"][0] - p["dec"][0] for n, p in enumerate(persons) if n not in drop)


_stock: dict[str, dict] = {}


def stock_bull(co: str, mk: str):
    if co not in _stock:
        _stock[co] = load(DATA / "stock" / f"{co}.json", {}).get("bull", {})
    row = _stock[co].get(mk)
    return list(row) if row else None


def load(path: Path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def main() -> int:
    now = datetime.now(TW)
    old = load(OUT, {"months": {}})
    revenue = Revenue(now)

    # 總表月份的申報表；同一公司同一資料月份取最後公告的
    latest: dict[tuple, dict] = {}
    for path in sorted((DATA / "filings").glob("*.json")):
        for f in load(path, []):
            k = (f["co_id"], (f["data_year"] + 1911) * 12 + f["data_month"] - 1)
            if k not in latest or f["announce_time"] >= latest[k]["announce_time"]:
                latest[k] = f
    if not latest:
        raise RuntimeError("data/filings 沒有申報表")
    fresh = sorted({i for _, i in latest})[-KEEP_FRESH:]

    months = {k: dict(v) for k, v in old["months"].items()}
    todo: dict[str, list[int]] = {}
    for (co, i), f in sorted(latest.items()):
        row = months.setdefault(roc_key(i), {})
        if net_buy(f["rows"]) < NET_BUY:
            row.pop(co, None)
            continue
        # 剛加入成交量名單的公司：先用 stock_data.py 替名單外公司算好的同一套數字（data/stock/代號.json）
        prev = row.get(co) or stock_bull(co, roc_key(i)) or [None] * 5
        row[co] = list(prev) + [None] * (5 - len(prev))
        if i in fresh or None in prev[:3]:
            new = [revenue.growth(co, i, 3), revenue.growth(co, i, 12), revenue.new_high(co, i)]
            row[co] = [n if n is not None else p for n, p in zip(new, prev)] + [prev[3], row[co][4]]
        if i in fresh or row[co][4] is None:
            before = revenue.growth(co, i - 1, 3)
            row[co][4] = before if before is not None else row[co][4]
        if row[co][3] is None and i >= fresh[0]:
            todo.setdefault(co, []).append(i)

    failed = []
    if todo:
        first = min(min(v) for v in todo.values())
        days = sorted(fetch_adjusted("2330", "上市", first))          # 用台積電的交易日當全市場交易日
        market = {co: f["market"] for (co, _), f in latest.items()}
        prices = {}
        if len(days) >= 60:                                          # 連台積電都抓不到就不用試其他公司；營收照樣存
            with ThreadPoolExecutor(4) as ex:
                prices = dict(zip(todo, ex.map(lambda co: fetch_adjusted(co, market[co], first), todo)))
        for co, items in todo.items():
            if not prices.get(co):
                failed.append(co)
                continue
            for i in items:
                months[roc_key(i)][co][3] = max_drop(prices[co], days, i)

    for k in (roc_key(i) for i in fresh):
        v = months.get(k, {}).values()
        print(f"{k}：淨買 {len(v)} 家，還沒有營收 {sum(None in x[:3] for x in v)} 家，沒有跌幅 {sum(x[3] is None for x in v)} 家")
    new = {"revenue_month": revenue.latest, "months": {k: dict(sorted(v.items())) for k, v in sorted(months.items()) if v}}
    if any(new[k] != old.get(k) for k in new):
        OUT.write_text(json.dumps({"updated": now.strftime("%Y/%m/%d %H:%M"), **new},
                                  ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print("已更新 data/bull.json")
    if len(failed) > min(5, len(todo) * 0.5):
        print(f"太多公司抓不到股價：{len(failed)}/{len(todo)} 家 {failed[:20]}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

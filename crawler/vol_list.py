"""
產生 vol_condition.csv：篩掉成交金額太小、不好買賣的個股（取代每月在 XQ 執行、匯出、整理、上傳的手動流程）

條件（robert 2026-12-24 決定，取代原本的「最小量 150 張＋均量 200 張」）：
  篩選月份內每個交易日各算一次「含當天往前 10 個交易日的平均成交金額」（10 日均額），
  其中最小的一天 ≥ 2,000 萬元才列入。評估經過見 README「已做過的評估」2026-12-23、12-24 兩節。
  沒有成交的日子（停牌等）當作沒有 K 棒：不列入、也不算在 10 天裡；上市不到 10 天的用現有天數平均
範圍：上市、上櫃普通股（證交所 ISIN 一覽表，和 crawler/companies.py 相同）

資料來源：證交所 MI_INDEX（上市每日收盤行情）、櫃買中心 dailyQuotes（上櫃每日收盤行情）的成交金額、成交股數
  每月抓篩選月份加往前約 30 天（給 10 日均額用），證交所會擋太密集的請求，每次間隔 3 秒

資料檢查（任何一項不通過 → 結束並回報錯誤、保留舊名單；GitHub 會寄信通知執行失敗）：
  公司清單 ≥ 1500 檔、每個交易日上市 ≥ 800 檔且上櫃 ≥ 600 檔、篩選月份交易日 15～23 天、
  符合條件 300～1200 檔、和舊名單相比移除不超過一半

用法：
  python crawler/vol_list.py            # 篩選月份 = 上個月（台灣時間）；名單已經是那個月的就直接結束
  python crawler/vol_list.py 202611     # 指定西元年月（一定重算）
環境變數：OUT（輸出路徑，預設 vol_condition.csv）
"""
import concurrent.futures as cf
import csv
import datetime as dt
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from companies import fetch_companies  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(os.environ.get("OUT") or ROOT / "vol_condition.csv")
MIN_AMT = 2000         # 10 日均額最小值的門檻（萬元）
DAYS_AVG = 10          # 幾日平均
LOOKBACK_DAYS = 30     # 10 日均額要往前多抓約 10 個交易日
HEADER = ["代碼", "商品", "符合條件", "最小10日均額日期", "最小10日均額(萬元)",
          "當日成交金額(萬元)", "當日成交量(張)"]


class DataError(RuntimeError):
    """資料來源有問題：不產生新名單"""


def get_json(url: str) -> dict:
    # 櫃買中心偶爾會連續幾分鐘回 522（伺服器逾時），所以重試等久一點（最多約 12 分鐘）
    for attempt in range(8):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
        except Exception as ex:  # noqa: BLE001
            if attempt == 7:
                raise DataError(f"讀取失敗：{url}（{ex}）") from ex
            wait = min(30 * (attempt + 1), 150)
            print(f"    讀取失敗（{ex}），{wait} 秒後重試")
            time.sleep(wait)
    return {}


def num(s) -> float | None:
    try:
        return float(str(s).replace(",", "").strip())
    except ValueError:
        return None


def pick_table(j: dict, code_names: tuple):
    """從回應的 tables 找出有「代號」「成交股數」「成交金額」欄位的那一張表"""
    tables = j.get("tables") or []
    if not tables and j.get("fields") and j.get("data"):
        tables = [j]
    for t in tables:
        fields = [str(f).strip() for f in (t.get("fields") or [])]
        ci = next((i for i, f in enumerate(fields) if f in code_names), None)
        vi = next((i for i, f in enumerate(fields) if "成交股數" in f), None)
        ai = next((i for i, f in enumerate(fields) if "成交金額" in f), None)
        if None not in (ci, vi, ai) and t.get("data"):
            return ci, vi, ai, t["data"]
    return None


def to_bars(t) -> dict[str, tuple[float, float]]:
    """{代號: (成交張數, 成交金額萬元)}；沒有成交（0 股）的不放，當作那天沒有 K 棒"""
    out = {}
    if t:
        ci, vi, ai, rows = t
        for r in rows:
            v, a = num(r[vi]), num(r[ai])
            if v and a:
                out[str(r[ci]).strip()] = (v / 1000, a / 1e4)
    return out


def twse_day(d: dt.date) -> dict[str, tuple[float, float]]:
    j = get_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX"
                 f"?date={d:%Y%m%d}&type=ALLBUT0999&response=json")
    time.sleep(3)
    if str(j.get("stat", "")).upper() != "OK":
        return {}
    return to_bars(pick_table(j, ("證券代號",)))


def tpex_day(d: dt.date) -> dict[str, tuple[float, float]]:
    j = get_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes"
                 f"?date={d:%Y/%m/%d}&type=EW&response=json")
    time.sleep(3)
    return to_bars(pick_table(j, ("代號", "證券代號")))


def target_month(arg: str | None) -> tuple[dt.date, dt.date]:
    if arg:
        y, m = int(arg[:4]), int(arg[4:6])
    else:
        today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=8)).date()
        prev = today.replace(day=1) - dt.timedelta(days=1)
        y, m = prev.year, prev.month
    start = dt.date(y, m, 1)
    end = dt.date(y + (m == 12), m % 12 + 1, 1) - dt.timedelta(days=1)
    return start, end


def load_days(start: dt.date, end: dt.date) -> list[tuple[dt.date, dict[str, tuple[float, float]]]]:
    """[(交易日, {代號: (張數, 萬元)}), ...]；上市、上櫃同時抓（不同網站，互不影響）"""
    weekdays = []
    d = start - dt.timedelta(days=LOOKBACK_DAYS)
    while d <= end:
        if d.weekday() < 5:
            weekdays.append(d)
        d += dt.timedelta(days=1)
    with cf.ThreadPoolExecutor(2) as ex:
        f_tw = ex.submit(lambda: [twse_day(x) for x in weekdays])
        f_tp = ex.submit(lambda: [tpex_day(x) for x in weekdays])
        tw, tp = f_tw.result(), f_tp.result()
    days = []
    for d, a, b in zip(weekdays, tw, tp):
        if not a and not b:              # 兩邊都沒資料 = 休市
            continue
        if len(a) < 800 or len(b) < 600:
            raise DataError(f"{d} 資料不完整（上市 {len(a)} 檔、上櫃 {len(b)} 檔）")
        days.append((d, {**b, **a}))
    return days


def build(start: dt.date, end: dt.date) -> tuple[list[list], dict[str, str]]:
    """回傳 (符合條件的列, {沒過關的代號: 原因})"""
    stocks = {c[0]: c[1] for c in fetch_companies()}
    if len(stocks) < 1500:
        raise DataError(f"公司清單筆數異常（{len(stocks)} 檔）")
    print(f"上市櫃普通股 {len(stocks)} 檔；篩選月份 {start:%Y/%m}；"
          f"條件：{DAYS_AVG} 日平均成交金額的最小值 ≥ {MIN_AMT:,} 萬元")

    days = load_days(start, end)
    month = [i for i, (d, _) in enumerate(days) if start <= d <= end]
    print(f"讀取 {len(days)} 個交易日；{start:%Y/%m} 交易日 {len(month)} 天")
    if not 15 <= len(month) <= 23:
        raise DataError(f"{start:%Y/%m} 交易日天數異常（{len(month)} 天）")
    if month[0] < DAYS_AVG - 1:
        raise DataError(f"篩選月份前的交易日只有 {month[0]} 天，不夠算 {DAYS_AVG} 日均額")

    rows, why = [], {}
    for code in sorted(stocks):
        allbars = [i for i in range(len(days)) if code in days[i][1]]
        bars = [k for k, i in enumerate(allbars) if start <= days[i][0] <= end]
        if not bars:
            why[code] = "篩選月份內沒有成交"
            continue
        avg = {}
        for k in bars:
            w = allbars[max(0, k - DAYS_AVG + 1):k + 1]
            avg[k] = sum(days[i][1][code][1] for i in w) / len(w)
        k = min(bars, key=lambda k: (avg[k], k))
        i = allbars[k]
        low_d = f"{days[i][0]:%Y%m%d}"
        vol, amt = days[i][1][code]
        if avg[k] < MIN_AMT:
            why[code] = f"{DAYS_AVG} 日均額最小 {avg[k]:,.0f} 萬（{low_d}）"
            continue
        rows.append([code, stocks[code], "O", low_d, round(avg[k], 1), round(amt, 1), int(vol + 0.5)])
    return rows, why


def write_csv(rows: list[list]) -> None:
    with open(OUT, "w", encoding="cp950", errors="replace", newline="") as f:
        w = csv.writer(f, lineterminator="\r\n")
        w.writerow(HEADER)
        w.writerows(rows)


def read_rows(path: Path) -> list[list[str]]:
    if not path.exists():
        return []
    for enc in ("cp950", "utf-8-sig"):
        try:
            with open(path, encoding=enc, newline="") as f:
                return [r for r in list(csv.reader(f))[1:] if r and r[0].strip()]
        except UnicodeDecodeError:
            continue
    return []


def main() -> None:
    forced = len(sys.argv) > 1
    start, end = target_month(sys.argv[1] if forced else None)
    old_rows = read_rows(OUT)
    old = {r[0].strip() for r in old_rows}
    # 排程每月 1～7 日每天都會跑：名單已經是這個月份算出來的（最小均額日期都在篩選月份內）就不用重做
    ym = f"{start:%Y%m}"
    if not forced and old_rows and all(len(r) > 3 and r[3].startswith(ym) for r in old_rows):
        print(f"{OUT.name} 已經是 {start:%Y/%m} 的名單，不用更新")
        return
    rows, why = build(start, end)
    new = {r[0] for r in rows}
    print(f"符合條件 {len(rows)} 檔")
    if old:
        print(f"和舊名單（{len(old)} 檔）比較：新增 {len(new - old)} 檔、移除 {len(old - new)} 檔")
        for r in rows:
            if r[0] not in old:
                print(f"  新增 {r[0]} {r[1]}：{DAYS_AVG} 日均額最小 {r[4]:,.0f} 萬（{r[3]}）")
        for code in sorted(old - new):
            print(f"  移除 {code}：{why.get(code, '已不在上市櫃普通股清單')}")
    if not 300 <= len(rows) <= 1200:
        raise DataError(f"符合條件 {len(rows)} 檔，數量不合理")
    if old and len(old - new) > len(old) / 2:
        raise DataError(f"和舊名單相比移除 {len(old - new)} 檔，超過一半，看起來不正常")
    write_csv(rows)
    print(f"已寫入 {OUT}")


if __name__ == "__main__":
    try:
        main()
    except DataError as ex:
        print(f"::error::成交量名單沒有更新，保留舊名單。原因：{ex}")
        sys.exit(1)

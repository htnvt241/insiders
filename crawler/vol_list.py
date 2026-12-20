"""
產生 vol_condition.csv：篩掉成交量太小的個股（取代每月在 XQ 執行、匯出、整理的手動流程）

條件（和 XQ 匯出的名單相同）：
  上市、上櫃普通股，在「篩選月份」內每一個交易日的成交量都 ≥ MIN_LOTS 張（預設 150 張）
欄位：
  代碼, 商品, 符合條件(O), 最小成交量日期, 最低成交量(張), 當日最低量之10均量, 當日最低量之50均量
  （10 / 50 均量 = 最低量那一天往前算 10 / 50 個交易日的平均成交量，含當天）

資料來源：證交所 MI_INDEX（上市每日收盤行情）、櫃買中心 dailyQuotes（上櫃每日收盤行情）

用法：
  python crawler/vol_list.py            # 篩選月份 = 上個月（台灣時間）
  python crawler/vol_list.py 202611     # 指定西元年月
環境變數：MIN_LOTS（門檻張數）、OUT（輸出路徑，預設 vol_condition.csv）
"""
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
MIN_LOTS = float(os.environ.get("MIN_LOTS") or 150)
LOOKBACK_DAYS = 110          # 50 均量要往前多抓約 50 個交易日
HEADER = ["代碼", "商品", "符合條件", "最小成交量日期", "最低成交量(張)",
          "當日最低量之10均量", "當日最低量之50均量"]
UA = {"User-Agent": "Mozilla/5.0"}


def get_json(url: str) -> dict:
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=UA)
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
        except Exception as ex:  # noqa: BLE001
            if attempt == 3:
                raise
            print(f"    讀取失敗（{ex}），{15 * (attempt + 1)} 秒後重試")
            time.sleep(15 * (attempt + 1))
    return {}


def num(s) -> float | None:
    s = str(s).replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def pick_table(j: dict, code_names: tuple, vol_name: str):
    """從回應的 tables 找出有「代號」和「成交股數」欄位的那一張表"""
    tables = j.get("tables") or []
    if not tables and j.get("fields") and j.get("data"):
        tables = [j]
    for t in tables:
        fields = [str(f).strip() for f in (t.get("fields") or [])]
        ci = next((i for i, f in enumerate(fields) if f in code_names), None)
        vi = next((i for i, f in enumerate(fields) if vol_name in f), None)
        if ci is not None and vi is not None and t.get("data"):
            return ci, vi, t["data"]
    return None


def day_volumes(d: dt.date) -> dict[str, float]:
    """某一天上市＋上櫃每檔股票的成交股數；休市回傳空 dict"""
    out = {}
    twse = get_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX"
                    f"?date={d:%Y%m%d}&type=ALLBUT0999&response=json")
    t = pick_table(twse, ("證券代號",), "成交股數") if str(twse.get("stat", "")).upper() == "OK" else None
    if t:
        ci, vi, rows = t
        for r in rows:
            v = num(r[vi])
            if v is not None:
                out[str(r[ci]).strip()] = v
    time.sleep(3)
    if not out:            # 證交所沒資料 = 休市，櫃買也不用查
        return out
    tpex = get_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes"
                    f"?date={d:%Y/%m/%d}&type=EW&response=json")
    t = pick_table(tpex, ("代號", "證券代號"), "成交股數")
    if not t:
        raise RuntimeError(f"{d} 證交所有資料但櫃買中心沒有，請稍後再試")
    ci, vi, rows = t
    for r in rows:
        v = num(r[vi])
        if v is not None:
            out[str(r[ci]).strip()] = v
    time.sleep(3)
    return out


def target_month(arg: str | None) -> tuple[dt.date, dt.date]:
    if arg:
        y, m = int(arg[:4]), int(arg[4:6])
    else:
        today = (dt.datetime.utcnow() + dt.timedelta(hours=8)).date()
        first = today.replace(day=1) - dt.timedelta(days=1)
        y, m = first.year, first.month
    start = dt.date(y, m, 1)
    end = (dt.date(y + (m == 12), m % 12 + 1, 1) - dt.timedelta(days=1))
    return start, end


def build(start: dt.date, end: dt.date) -> list[list]:
    stocks = {c[0]: c[1] for c in fetch_companies()}
    print(f"上市櫃普通股 {len(stocks)} 檔；篩選月份 {start:%Y/%m}；門檻 {MIN_LOTS:g} 張")

    days: list[tuple[dt.date, dict]] = []
    d = start - dt.timedelta(days=LOOKBACK_DAYS)
    while d <= end:
        if d.weekday() < 5:
            vols = day_volumes(d)
            if vols:
                days.append((d, vols))
                print(f"  {d}：{len(vols)} 檔")
        d += dt.timedelta(days=1)
    month_idx = [i for i, (day, _) in enumerate(days) if day >= start]
    if not month_idx:
        raise RuntimeError("篩選月份沒有任何交易日資料")
    print(f"篩選月份交易日 {len(month_idx)} 天，總共讀取 {len(days)} 個交易日")

    def avg(code: str, i: int, n: int) -> float | None:
        vs = [days[k][1][code] for k in range(max(0, i - n + 1), i + 1) if code in days[k][1]]
        return sum(vs) / len(vs) / 1000 if vs else None

    rows = []
    for code in sorted(stocks):
        # 月內每一天都要有成交資料（停牌、月中才上市的不列入）
        if any(code not in days[i][1] for i in month_idx):
            continue
        low_i = min(month_idx, key=lambda i: (days[i][1][code], i))
        low = days[low_i][1][code] / 1000
        if low < MIN_LOTS:
            continue
        a10, a50 = avg(code, low_i, 10), avg(code, low_i, 50)
        rows.append([code, stocks[code], "O", f"{days[low_i][0]:%Y%m%d}", int(low),
                     round(a10, 2), round(a50, 2)])
    return rows


def write_csv(rows: list[list]) -> None:
    with open(OUT, "w", encoding="cp950", errors="replace", newline="") as f:
        w = csv.writer(f, lineterminator="\r\n")
        w.writerow(HEADER)
        w.writerows(rows)


def read_codes(path: Path) -> set[str]:
    if not path.exists():
        return set()
    for enc in ("cp950", "utf-8-sig"):
        try:
            with open(path, encoding=enc, newline="") as f:
                return {r[0].strip() for r in list(csv.reader(f))[1:] if r and r[0].strip()}
        except UnicodeDecodeError:
            continue
    return set()


if __name__ == "__main__":
    start, end = target_month(sys.argv[1] if len(sys.argv) > 1 else None)
    old = read_codes(OUT)
    rows = build(start, end)
    if len(rows) < 300:            # 資料異常就不覆蓋舊檔
        raise SystemExit(f"符合條件只有 {len(rows)} 檔，看起來不正常，不覆蓋 {OUT.name}")
    write_csv(rows)
    new = {r[0] for r in rows}
    print(f"已寫入 {OUT}：{len(rows)} 檔")
    if old:
        print(f"和舊名單比較：新增 {len(new - old)} 檔 {sorted(new - old)}")
        print(f"              移除 {len(old - new)} 檔 {sorted(old - new)}")

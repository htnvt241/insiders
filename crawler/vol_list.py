"""
產生 vol_condition.csv：篩掉成交量太小的個股（取代每月在 XQ 執行、匯出、整理、上傳的手動流程）

條件（robert 在 XQ 設定的條件，兩個都要符合）：
  (1) 篩選月份內，單日最小成交量 ≥ 150 張；最小量那一天稱為「日期A」
  (2) 日期A 的 10 日均量 ≥ 200 張，或 日期A 的 50 日均量 ≥ 200 張
  均量 = 日期A 往前算 10 / 50 個交易日（含日期A）的平均成交量
範圍：上市、上櫃普通股

資料來源：「均線發散突破」網站（htnvt241/ma-breakout）每天產生的公開資料，不另外抓證交所
  {MA_URL}data/stocks.json      股票清單：list = [[代號, 名稱, 市場, 產業, 上市日], ...]
  {MA_URL}data/px/<代號>.json   日 K：d0 = 第一天 YYYYMMDD、dd = 和前一筆差幾天、v = 成交張數
  ※ ma-breakout 改了這兩個檔案的位置或格式，這支程式會在下面的資料檢查失敗、不覆蓋舊名單

資料檢查（任何一項不通過 → 結束並回報錯誤、保留舊名單；GitHub 會寄信通知執行失敗）：
  股票清單 ≥ 1500 檔、日 K 讀得到 ≥ 95%、資料已涵蓋整個篩選月份、
  篩選月份交易日 15～23 天（每月 5 日以後資料還沒出齊也算失敗）、符合條件 300～1200 檔、和舊名單相比移除不超過一半

用法：
  python crawler/vol_list.py            # 篩選月份 = 上個月（台灣時間）
  python crawler/vol_list.py 202611     # 指定西元年月
環境變數：OUT（輸出路徑，預設 vol_condition.csv）、MA_URL（資料網址）
"""
import concurrent.futures as cf
import csv
import datetime as dt
import json
import os
import sys
import time
import urllib.request
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(os.environ.get("OUT") or ROOT / "vol_condition.csv")
MA_URL = (os.environ.get("MA_URL") or "https://htnvt241.github.io/ma-breakout/").rstrip("/") + "/"
MIN_LOW = 150          # 條件 (1)：單日最小成交量（張）
MIN_AVG = 200          # 條件 (2)：10 日或 50 日均量（張）
HEADER = ["代碼", "商品", "符合條件", "最小成交量日期", "最低成交量(張)",
          "當日最低量之10均量", "當日最低量之50均量"]


class DataError(RuntimeError):
    """資料來源有問題：不產生新名單"""


class NotReady(Exception):
    """篩選月份的資料還沒出齊：這次先不做，下次排程再試"""


def tw_today() -> dt.date:
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=8)).date()


def get_json(url: str):
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
        except urllib.error.HTTPError as ex:
            if ex.code == 404:
                return None
            err = ex
        except Exception as ex:  # noqa: BLE001
            err = ex
        time.sleep(5 * (attempt + 1))
    raise err


def load_stocks() -> list[list]:
    js = get_json(MA_URL + "data/stocks.json")
    lst = (js or {}).get("list") if isinstance(js, dict) else None
    if not lst or len(lst) < 1500:
        raise DataError(f"ma-breakout 股票清單讀不到或筆數異常（{len(lst or [])} 檔）：{MA_URL}data/stocks.json")
    return lst


def decode_px(js) -> list[tuple[str, int]]:
    """日 K 檔 → [(YYYY-MM-DD, 成交張數), ...]"""
    if not isinstance(js, dict) or not all(k in js for k in ("d0", "dd", "v")):
        raise DataError("日 K 檔缺少 d0 / dd / v 欄位")
    if len(js["dd"]) != len(js["v"]):
        raise DataError("日 K 檔 dd 和 v 長度不同")
    d = dt.datetime.strptime(str(js["d0"]), "%Y%m%d").date()
    out = []
    for dd, v in zip(js["dd"], js["v"]):
        d += dt.timedelta(days=dd)
        out.append((d.isoformat(), v))
    return out


def target_month(arg: str | None) -> tuple[str, str]:
    if arg:
        y, m = int(arg[:4]), int(arg[4:6])
    else:
        prev = tw_today().replace(day=1) - dt.timedelta(days=1)
        y, m = prev.year, prev.month
    start = dt.date(y, m, 1)
    end = dt.date(y + (m == 12), m % 12 + 1, 1) - dt.timedelta(days=1)
    return start.isoformat(), end.isoformat()


def build(start: str, end: str) -> tuple[list[list], dict[str, str]]:
    """回傳 (符合條件的列, {沒過關的代號: 原因})"""
    stocks = load_stocks()
    print(f"ma-breakout 股票清單 {len(stocks)} 檔；篩選月份 {start[:7]}；"
          f"條件：最小量 ≥ {MIN_LOW} 張，且 10 日或 50 日均量 ≥ {MIN_AVG} 張")

    def one(code):
        return code, get_json(f"{MA_URL}data/px/{code}.json")

    px, missing = {}, []
    with cf.ThreadPoolExecutor(8) as ex:
        for code, js in ex.map(one, [s[0] for s in stocks]):
            if js is None:
                missing.append(code)
            else:
                px[code] = decode_px(js)
    print(f"日 K 讀到 {len(px)} 檔，讀不到 {len(missing)} 檔")
    if len(px) < 0.95 * len(stocks):
        raise DataError(f"日 K 讀不到的太多（{len(missing)} / {len(stocks)}）")

    # 交易日 = 至少 30% 股票有資料的日子（和 ma-breakout 相同的判斷方式）
    cnt = Counter(d for rows in px.values() for d, _ in rows)
    cal = sorted(d for d, k in cnt.items() if k >= 0.3 * len(px))
    last_wd = dt.date.fromisoformat(end)
    while last_wd.weekday() >= 5:
        last_wd -= dt.timedelta(days=1)
    if not cal or cal[-1] < last_wd.isoformat():
        msg = f"資料最新只到 {cal[-1] if cal else '無'}，還沒涵蓋整個 {start[:7]}"
        if tw_today().isoformat()[:7] > start[:7] and tw_today().day >= 5:
            raise DataError(msg)
        raise NotReady(msg)
    month = [d for d in cal if start <= d <= end]
    print(f"{start[:7]} 交易日 {len(month)} 天：{month[0]} ～ {month[-1]}")
    if not 15 <= len(month) <= 23:
        raise DataError(f"{start[:7]} 交易日天數異常（{len(month)} 天）")

    names = {s[0]: s[1] for s in stocks}
    rows, no_trade = [], 0
    why = {s[0]: "ma-breakout 讀不到日 K" for s in stocks if s[0] not in px}
    for code in sorted(px):
        vol = dict(px[code])
        gaps = [d for d in month if d not in vol]
        if gaps:                                 # 月內有停牌、零成交或還沒上市 → 視同量不足
            no_trade += 1
            why[code] = f"月內 {len(gaps)} 天沒有成交資料（{', '.join(gaps[:5])}）"
            continue
        low_d = min(month, key=lambda d: (vol[d], d))
        low = vol[low_d]
        if low < MIN_LOW:
            why[code] = f"最小量 {low} 張（{low_d}）"
            continue
        hist = [v for d, v in px[code] if d <= low_d]
        a10 = sum(hist[-10:]) / len(hist[-10:])
        a50 = sum(hist[-50:]) / len(hist[-50:])
        if a10 < MIN_AVG and a50 < MIN_AVG:
            why[code] = f"最小量 {low} 張（{low_d}），但 10 日均量 {a10:.1f}、50 日均量 {a50:.1f} 都 < {MIN_AVG}"
            continue
        rows.append([code, names.get(code, ""), "O", low_d.replace("-", ""), int(low),
                     round(a10, 2), round(a50, 2)])
    print(f"月內有缺資料（停牌、零成交、新上市）而排除：{no_trade} 檔")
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
    # 排程每月 1～7 日每天都會跑：名單已經是這個月份算出來的（最小量日期都在篩選月份內）就不用重做
    ym = start[:7].replace("-", "")
    if not forced and old_rows and all(len(r) > 3 and r[3].startswith(ym) for r in old_rows):
        print(f"{OUT.name} 已經是 {start[:7]} 的名單，不用更新")
        return
    rows, why = build(start, end)
    new = {r[0] for r in rows}
    print(f"符合條件 {len(rows)} 檔")
    if old:
        print(f"和舊名單（{len(old)} 檔）比較：新增 {len(new - old)} 檔、移除 {len(old - new)} 檔")
        for r in rows:
            if r[0] not in old:
                print(f"  新增 {r[0]} {r[1]}：最小量 {r[4]} 張（{r[3]}），10 日均量 {r[5]}、50 日均量 {r[6]}")
        for code in sorted(old - new):
            print(f"  移除 {code}：{why.get(code, '不在 ma-breakout 股票清單')}")
    if not 300 <= len(rows) <= 1200:
        raise DataError(f"符合條件 {len(rows)} 檔，數量不合理")
    if old and len(old - new) > len(old) / 2:
        raise DataError(f"和舊名單相比移除 {len(old - new)} 檔，超過一半，看起來不正常")
    write_csv(rows)
    print(f"已寫入 {OUT}")


if __name__ == "__main__":
    try:
        main()
    except NotReady as ex:
        print(f"{ex}；先不更新，下次排程再試")
    except DataError as ex:
        print(f"::error::成交量名單沒有更新，保留舊名單。原因：{ex}")
        sys.exit(1)

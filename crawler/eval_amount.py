"""
一次性評估：把 vol_condition.csv 的條件從「成交量（張）」改成「10 日平均成交金額」會怎樣（2026-12-23）

新條件（robert 提的）：上個月每個交易日各算一次「含當天往前 10 個交易日的平均成交金額」，
其中最小的一天 ≥ 門檻（2,000 萬）。沒有成交的日子當作沒有 K 棒（和 vol_list.py 相同）。

輸出（印在執行紀錄，另存 eval_amount.json）：
  (1) 2026/06～11 每個月：現行條件、各門檻的名單家數（含／不含金融保險）、和現行名單的新增／剔除
  (2) 11 月：新增、剔除的代表例子，3008 大立光的數字
  (3) 流動性：各名單裡「月內最小單日成交金額」「月內最小單日張數」的分布
  (4) 11 月新增公司（2,000 萬、非金融）實際抓 115/12 公告的申報表，算出會上總表（條件 01～04）的家數
用法：python crawler/eval_amount.py
"""
import json
import statistics
import sys
import time
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vol_list as V  # noqa: E402
from companies import fetch_companies  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
import os
QUICK = os.environ.get("QUICK") == "1"     # 只算 11 月、印出完整名單、不抓申報表
MONTHS = [(2026, 11)] if QUICK else [(2026, m) for m in range(6, 12)]
THRESHOLDS = [500, 1000, 2000, 3000, 5000, 10000]   # 萬元
MAIN = 2000


def pick2(j, code_names):
    for t in j.get("tables") or ([j] if j.get("fields") else []):
        f = [str(x).strip() for x in (t.get("fields") or [])]
        ci = next((i for i, x in enumerate(f) if x in code_names), None)
        vi = next((i for i, x in enumerate(f) if "成交股數" in x), None)
        ai = next((i for i, x in enumerate(f) if "成交金額" in x), None)
        if None not in (ci, vi, ai) and t.get("data"):
            return ci, vi, ai, t["data"]
    return None


def to_va(t):
    out = {}
    if t:
        ci, vi, ai, rows = t
        for r in rows:
            v, a = V.num(r[vi]), V.num(r[ai])
            if v and a:
                out[str(r[ci]).strip()] = (v / 1000, a / 1e4)   # (張, 萬元)
    return out


def twse(d):
    j = V.get_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX"
                   f"?date={d:%Y%m%d}&type=ALLBUT0999&response=json")
    time.sleep(3)
    return to_va(pick2(j, ("證券代號",))) if str(j.get("stat", "")).upper() == "OK" else {}


def tpex(d):
    j = V.get_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes"
                   f"?date={d:%Y/%m/%d}&type=EW&response=json")
    time.sleep(3)
    return to_va(pick2(j, ("代號", "證券代號")))


def load_days(start, end):
    import concurrent.futures as cf
    wd, d = [], start
    while d <= end:
        if d.weekday() < 5:
            wd.append(d)
        d += timedelta(days=1)
    with cf.ThreadPoolExecutor(2) as ex:
        a = ex.submit(lambda: [twse(x) for x in wd])
        b = ex.submit(lambda: [tpex(x) for x in wd])
        tw, tp = a.result(), b.result()
    days = []
    for d, x, y in zip(wd, tw, tp):
        if not x and not y:
            continue
        if len(x) < 800 or len(y) < 600:
            raise SystemExit(f"{d} 資料不完整 {len(x)} {len(y)}")
        days.append((d, {**y, **x}))
    return days


def month_stats(days, code, idx):
    """回傳 dict：現行條件判斷用的值、10 日均額最小值、最小單日金額／張數"""
    bars = [i for i in idx if code in days[i][1]]
    if not bars:
        return None
    allbars = [i for i in range(len(days)) if code in days[i][1]]
    pos = {i: k for k, i in enumerate(allbars)}
    vol = lambda i: int(days[i][1][code][0] + 0.5)   # noqa: E731
    amt = lambda i: days[i][1][code][1]              # noqa: E731
    low_i = min(bars, key=lambda i: (days[i][1][code][0], i))
    hist = [vol(i) for i in allbars[:pos[low_i] + 1]]
    a10v, a50v = sum(hist[-10:]) / len(hist[-10:]), sum(hist[-50:]) / len(hist[-50:])
    ma = {}
    for i in bars:
        w = allbars[max(0, pos[i] - 9):pos[i] + 1]
        ma[i] = sum(amt(k) for k in w) / len(w)
    mi = min(bars, key=lambda i: ma[i])
    return {
        "cur": vol(low_i) >= 150 and (a10v >= 200 or a50v >= 200),
        "low_vol": vol(low_i), "low_vol_d": f"{days[low_i][0]:%m/%d}",
        "min_ma10_amt": round(ma[mi]), "min_ma10_d": f"{days[mi][0]:%m/%d}",
        "min_day_amt": round(min(amt(i) for i in bars)),
        "med_day_amt": round(statistics.median(amt(i) for i in bars)),
        "min_day_vol": min(vol(i) for i in bars),
        "bars": len(bars), "days": len(idx),
    }


def pct(xs, ps=(10, 25, 50)):
    xs = sorted(xs)
    return {p: xs[min(len(xs) - 1, int(len(xs) * p / 100))] for p in ps} if xs else {}


def mops_added(codes: set[str]) -> dict:
    """抓 115/12/01～12/18 公告（資料月份 115/11）裡 codes 的申報表，算條件 01～04 符合幾家"""
    from crawl import MARKETS, search_day, to_announcement
    from insider_parser import analyze, fetch_detail_html
    anns = {}
    d = date(2026, 12, 1)
    while d <= date(2026, 12, 18):
        for typek, market in MARKETS:
            for r in search_day(typek, d):
                a = to_announcement(r, market)
                if a and a["co_id"] in codes and (a["data_year"], a["data_month"]) == (115, 11):
                    anns[a["co_id"]] = a
            time.sleep(0.7)
        d += timedelta(days=1)
    matched, failed = [], []
    for code, a in sorted(anns.items()):
        try:
            res = analyze(fetch_detail_html(a["co_id"], a["data_year"], a["data_month"]))
            if res["conditions"]:
                matched.append(f"{code} {a['co_name']} {res['conditions']}")
        except Exception as e:  # noqa: BLE001
            failed.append(f"{code}（{e}）")
        time.sleep(1.5)
    return {"companies": len(codes), "filed": len(anns), "matched": matched, "failed": failed}


def main():
    comp = {c[0]: c for c in fetch_companies()}
    fin = {k for k, c in comp.items() if "金融" in c[3]}
    days = load_days(date(2026, 9, 1) if QUICK else date(2026, 3, 1), date(2026, 11, 30))
    print(f"交易日 {len(days)} 天，公司 {len(comp)}（金融保險 {len(fin)}）")
    out = {"months": {}}
    prev = {}
    for y, m in MONTHS:
        idx = [i for i, (d, _) in enumerate(days) if d.year == y and d.month == m]
        st = {c: s for c in comp if (s := month_stats(days, c, idx))}
        cur = {c for c, s in st.items() if s["cur"]}
        res = {"trading_days": len(idx), "current": len(cur), "current_nonfin": len(cur - fin)}
        for t in THRESHOLDS:
            new = {c for c, s in st.items() if s["min_ma10_amt"] >= t}
            r = {"n": len(new), "nonfin": len(new - fin), "added": len(new - cur), "removed": len(cur - new),
                 "added_nonfin": len((new - cur) - fin), "removed_nonfin": len((cur - new) - fin)}
            if t in prev:
                r["new_vs_last_month"] = len(new - prev[t])
                r["new_vs_last_month_nonfin"] = len((new - prev[t]) - fin)
            prev[t] = new
            # 流動性：名單裡最差的公司
            r["min_day_amt_p"] = pct([st[c]["min_day_amt"] for c in new])
            r["min_day_vol_p"] = pct([st[c]["min_day_vol"] for c in new])
            r["below_50zhang_day"] = sum(1 for c in new if st[c]["min_day_vol"] < 50)
            res[t] = r
        res["cur_liq"] = {"min_day_amt_p": pct([st[c]["min_day_amt"] for c in cur]),
                          "min_day_vol_p": pct([st[c]["min_day_vol"] for c in cur])}
        out["months"][f"{y}{m:02d}"] = res
        print(json.dumps({f"{y}{m:02d}": res}, ensure_ascii=False))
        if m == 11:
            new = {c for c, s in st.items() if s["min_ma10_amt"] >= MAIN}
            ex = lambda c: {"code": c, "name": comp[c][1], "industry": comp[c][3], **st[c]}  # noqa: E731
            added = sorted(new - cur, key=lambda c: -st[c]["min_ma10_amt"])
            removed = sorted(cur - new, key=lambda c: st[c]["min_ma10_amt"])
            out["nov"] = {"3008": ex("3008") if "3008" in st else None,
                          "added": [ex(c) for c in added], "removed": [ex(c) for c in removed]}
            print("3008：", json.dumps(out["nov"]["3008"], ensure_ascii=False))
            print("新增前 15：", json.dumps(out["nov"]["added"][:15], ensure_ascii=False))
            print("新增最後 10：", json.dumps(out["nov"]["added"][-10:], ensure_ascii=False))
            print("剔除：", json.dumps(out["nov"]["removed"][:40], ensure_ascii=False))
            nov_added_nonfin = set(added) - fin
            nov_removed_nonfin = set(removed) - fin
            for t in THRESHOLDS:
                lst = sorted(c for c, s in st.items() if s["min_ma10_amt"] >= t)
                print(f"LIST {t} " + ",".join(lst))
            print("LIST cur " + ",".join(sorted(cur)))
            print("LIST fin " + ",".join(sorted(fin)))
    if QUICK:
        return
    out["mops_added"] = mops_added(nov_added_nonfin)
    print("新增公司 115/11 申報表：", json.dumps(out["mops_added"], ensure_ascii=False))
    out["removed_nonfin"] = sorted(nov_removed_nonfin)
    (ROOT / "eval_amount.json").write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()

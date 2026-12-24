"""
「股價 vs 內部人買賣圖」背景預先計算

在 GitHub Actions 跑完爬蟲後執行：替總表（data/records）裡出現的公司，
預先抓好最近 5 年（61 個月）的內部人買賣與月股價，存成 data/history/代號.json。
網站畫圖時先讀這個檔，就不用等觀測站。

內部人資料優先用爬蟲已存好的完整申報表（archive/filings 的 5 年回補＋data/filings 的每日爬蟲），
完全不用再問觀測站；只有不在這兩處的公司（例如已不在 vol_condition.csv 名單上）才向觀測站查。
用現成申報表的公司，檔案會標 "source": "local"，網頁看到這個標記、且爬蟲最近有跑過，就不再向觀測站查公告。

每家公司的檔案內容：
  {
    "co_id", "co_name", "market",
    "rule_ver":  整理規則版本（要和 assets/parser.js 的 RULE_VER 相同）,
    "price_ver": 均價算法版本（要和 assets/chart.js 的 PRICE_VER 相同）,
    "searched_to": 已向觀測站查到哪一天的公告（民國年 115/12/11）,
    "months": { "11511": { "a": 公告時間, "t": [[身分姓名, 集中增加, 私募增加, 集中減少, 私募減少], ...] } },
                 （夫妻互相申報的同一批股票只留一列，見 insider_parser.py 的 couple_duplicates）
    "prices": { "202511": { "c": 月底收盤, "a": 當月均價（每日收盤平均） } }
  }

用法：
  python crawler/history.py                 # 預設最多跑 60 分鐘，沒做完的下次接著做
  python crawler/history.py --minutes 5 --only 8299,2330
"""

import argparse
import gzip
import json
import random
import re
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from crawl import SEARCH_URL, _post, roc_to_date, date_to_roc, load_json  # noqa: E402
from insider_parser import RULE_VER, analyze, chart_rows, fetch_detail_html, merge_persons  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RECORD_DIR = ROOT / "data" / "records"
HIST_DIR = ROOT / "data" / "history"
FILING_DIRS = [ROOT / "archive" / "filings", ROOT / "data" / "filings"]   # 爬蟲存好的完整申報表
STATUS_FILE = ROOT / "data" / "status.json"

PRICE_VER = 2            # 要和 assets/chart.js 的 PRICE_VER 相同
MONTHS = 60              # 本月往前 60 個月，共 61 個月（5 年）
RESEARCH_DAYS = 3        # 距離上次查公告超過幾天才再查一次
DELAY = (1.0, 1.5)       # 每次抓明細之間的等待秒數（避免觀測站封鎖）
TW = timezone(timedelta(hours=8))


def now_tw() -> datetime:
    return datetime.now(TW)


def idx_of(y: int, m: int) -> int:
    return y * 12 + m - 1


def roc_key(i: int) -> str:
    return f"{i // 12 - 1911}{i % 12 + 1:02d}"


def w_key(i: int) -> str:
    return f"{i // 12}{i % 12 + 1:02d}"


def last_day(y: int, m: int) -> int:
    return ((date(y + (m == 12), m % 12 + 1, 1)) - timedelta(days=1)).day


def save(path: Path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


# ── 爬蟲已存好的完整申報表 → 每家公司、每個資料月份的最新一份 ─────────────
def read_filings(path: Path) -> list[dict]:
    if path.suffix == ".gz":
        with gzip.open(path, "rt", encoding="utf-8") as f:
            return json.load(f)
    return json.loads(path.read_text(encoding="utf-8"))


def load_local_filings(from_key: str) -> dict:
    """回傳 {co_id: {"co_name", "market", "months": {資料年月 11511: {"a": 公告時間, "t": 圖表資料}}}}"""
    best: dict[tuple, dict] = {}
    for folder in FILING_DIRS:
        for path in sorted(folder.glob("*.json*")):
            try:
                filings = read_filings(path)
            except Exception as ex:
                print(f"讀取 {path.name} 失敗（{ex}），略過")
                continue
            for fl in filings:
                k = f"{fl['data_year']}{fl['data_month']:02d}"
                if k < from_key:
                    continue
                key = (fl["co_id"], k)
                old = best.get(key)
                if not old or roc_dt_key(fl["announce_time"]) > roc_dt_key(old["announce_time"]):
                    best[key] = fl
    out: dict[str, dict] = {}
    for (co_id, k), fl in best.items():
        persons = merge_persons([r for r in fl["rows"] if r["kind"] == "普通股"])
        co = out.setdefault(co_id, {"co_id": co_id, "co_name": fl["co_name"], "market": fl["market"],
                                     "months": {}, "_latest": ""})
        co["months"][k] = {"a": fl["announce_time"], "t": compact(chart_rows(persons))}
        if fl["announce_time"] > co["_latest"]:      # 公司名稱、市場用最新一份申報表的
            co.update(co_name=fl["co_name"], market=fl["market"], _latest=fl["announce_time"])
    return out


def roc_dt_key(s: str) -> tuple:
    """'115/12/03 16:58:10' → 可比較大小的 tuple（民國年位數不同也能正確比較）"""
    d, _, t = s.strip().partition(" ")
    return tuple(int(x) for x in d.split("/")) + tuple(int(x) for x in (t or "0:0:0").split(":"))


# ── 觀測站：某公司在一段公告日期內的「內部人持股異動」公告 ───────────────
def search_company(co_id: str, s: date, e: date) -> list[dict]:
    payload = dict(step="00", RADIO_CM="2", TYPEK="", CO_MARKET="", CO_ID=co_id, PRO_ITEM="",
                   SUBJECT="內部人持股異動", SDATE=date_to_roc(s), EDATE=date_to_roc(e), lang="TW", AN="")
    for attempt in range(3):
        try:
            text = _post(SEARCH_URL, payload).strip().lstrip("﻿").strip()
            if "查詢過於頻繁" in text:
                raise RuntimeError("查詢過於頻繁")
            rows = json.loads(text).get("data") or []
            return [r for r in rows if "內部人持股異動" in r.get("AN_NAME", "")]
        except Exception as ex:
            if attempt == 2:
                raise
            print(f"    公告查詢失敗（{ex}），{20 * (attempt + 1)} 秒後重試")
            time.sleep(20 * (attempt + 1))
    return []


# ── FinMind：一次取得一段期間的每日股價 ─────────────────────────────────
def fetch_prices(co_id: str, from_i: int, to_i: int) -> dict:
    s = f"{from_i // 12}-{from_i % 12 + 1:02d}-01"
    e = f"{to_i // 12}-{to_i % 12 + 1:02d}-{last_day(to_i // 12, to_i % 12 + 1):02d}"
    url = (f"https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice"
           f"&data_id={co_id}&start_date={s}&end_date={e}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    j = json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
    if j.get("status") != 200:
        raise RuntimeError(j.get("msg") or "FinMind 回應異常")
    by = {}
    for r in j.get("data") or []:
        if not (r.get("close") or 0) > 0:
            continue
        k = r["date"][:4] + r["date"][5:7]
        m = by.setdefault(k, {"sum": 0.0, "days": 0, "close": 0, "date": ""})
        m["sum"] += r["close"]; m["days"] += 1
        if r["date"] > m["date"]:
            m["date"], m["close"] = r["date"], r["close"]
    out = {}
    for i in range(from_i, to_i + 1):
        m = by.get(w_key(i))
        out[w_key(i)] = {"c": m["close"], "a": round(m["sum"] / m["days"], 2)} if m else {"c": None}
    return out


def compact(tidy: list[dict]) -> list:
    """只留圖表需要的：集中（第 1 項）與私募（第 3 項）的增加、減少"""
    out = []
    for p in tidy:
        i1, i3, d1, d3 = p["inc"][0], p["inc"][2], p["dec"][0], p["dec"][2]
        if i1 or i3 or d1 or d3:
            out.append([p["label"], i1, i3, d1, d3])
    return out


# ── 一家公司 ───────────────────────────────────────────────────────────
_price_fail = 0                                         # FinMind 連續失敗次數（可能達到每小時上限）


def update_company(co: dict, deadline: float, local: dict | None = None) -> str:
    """local：這家公司在爬蟲申報表裡的資料（load_local_filings 的一項）；有的話內部人資料直接用，不問觀測站"""
    global _price_fail
    path = HIST_DIR / f"{co['co_id']}.json"
    h = load_json(path, {})
    before = json.dumps(h, ensure_ascii=False, sort_keys=True)
    if h.get("rule_ver") != RULE_VER:                   # 整理規則改了 → 內部人資料全部重算
        h["months"], h["searched_to"] = {}, ""
    if h.get("price_ver") != PRICE_VER:
        h["prices"] = {}
    h.update(co_id=co["co_id"], co_name=co["co_name"], market=co["market"], rule_ver=RULE_VER, price_ver=PRICE_VER)
    h.setdefault("months", {}); h.setdefault("prices", {}); h.setdefault("searched_to", "")
    if h.get("span", 36) < MONTHS:                      # 以前只存 3 年 → 重新查一次完整的 5 年公告，補齊前面的月份
        h["searched_to"] = ""
        h["span"] = MONTHS

    t = now_tw()
    end_i = idx_of(t.year, t.month)
    start_i = end_i - MONTHS
    today = t.date()
    notes = []

    # 1. 股價：已結束、還沒存過的月份
    need = [i for i in range(start_i, end_i) if w_key(i) not in h["prices"]]
    if need and _price_fail >= 3:
        notes.append("股價這次先跳過（FinMind 連續失敗）")
    elif need:
        try:
            h["prices"].update(fetch_prices(co["co_id"], need[0], need[-1]))
            notes.append(f"股價 {len(need)} 個月")
            _price_fail = 0
        except Exception as ex:
            notes.append(f"股價失敗（{ex}）")
            _price_fail += 1
        time.sleep(0.5)

    if local is not None:
        return finish_local(h, path, before, local, start_i, t, notes)

    # 2. 內部人：查公告（第一次查 5 年，之後只查上次之後的新公告）
    ann_start = date((start_i + 1) // 12, (start_i + 1) % 12 + 1, 1)
    searched = roc_to_date(h["searched_to"]) if h["searched_to"] else None
    if searched and (today - searched).days < RESEARCH_DAYS:
        ranges = []
    else:
        s = max(ann_start, searched - timedelta(days=1)) if searched else ann_start
        ranges = []
        while s <= today:                                    # 觀測站一次最多查約 1 年
            e = min(date(s.year + 1, s.month, 1) - timedelta(days=1), today)
            ranges.append((s, e)); s = e + timedelta(days=1)
    latest = {}
    try:
        for s, e in ranges:
            for r in search_company(co["co_id"], s, e):
                ym = re.search(r"year=(\d+)&month=(\d+)", r.get("HYPERLINK", ""))
                if not ym:
                    continue
                y, m = int(ym.group(1)), int(ym.group(2))
                i = idx_of(y + 1911, m)
                if not (start_i <= i <= end_i):
                    continue
                a = f"{r['CDATE']} {r['CTIME']}"
                k = roc_key(i)
                if k not in latest or latest[k][0] < a:
                    latest[k] = (a, y, m)
            time.sleep(0.6)
    except Exception as ex:
        notes.append(f"公告查詢失敗（{ex}）")
        ranges = []                                           # 這次不更新 searched_to，下次重查
        latest = {}

    todo = [(k, v) for k, v in latest.items() if h["months"].get(k, {}).get("a") != v[0]]
    todo.sort(reverse=True)                                   # 新的月份先抓
    done = failed = 0
    for k, (a, y, m) in todo:
        if time.time() > deadline:
            notes.append("時間到，剩下的下次再抓")
            ranges = []                                       # 還沒抓完，下次要重查
            break
        try:
            res = analyze(fetch_detail_html(co["co_id"], y, m))
            h["months"][k] = {"a": a, "t": compact(chart_rows(res["persons"]))}
            done += 1
        except Exception:
            failed += 1
            ranges = []
        time.sleep(random.uniform(*DELAY))
    if ranges:
        h["searched_to"] = date_to_roc(today)
    if todo:
        notes.append(f"明細 {done}/{len(todo)}" + (f"（失敗 {failed}）" if failed else ""))

    # 只保留圖表範圍內的月份，檔案才不會越來越大
    h["months"] = {k: v for k, v in sorted(h["months"].items()) if k >= roc_key(start_i)}
    h["prices"] = {k: v for k, v in sorted(h["prices"].items()) if k >= w_key(start_i)}
    h["updated"] = t.strftime("%Y/%m/%d %H:%M")
    h.pop("source", None)
    save(path, h)
    return "、".join(notes) or "已是最新"


def finish_local(h: dict, path: Path, before: str, local: dict, start_i: int, t: datetime, notes: list) -> str:
    """內部人資料直接用爬蟲申報表；內容沒變就不重寫檔案（避免每次執行都改動幾百個檔）"""
    months = {k: v for k, v in local["months"].items() if k >= roc_key(start_i)}
    changed = sum(1 for k, v in months.items() if h["months"].get(k) != v)
    h["months"] = dict(sorted(months.items()))
    h["prices"] = {k: v for k, v in sorted(h["prices"].items()) if k >= w_key(start_i)}
    h["source"] = "local"
    h.pop("searched_to", None)
    if changed:
        notes.append(f"申報表 {changed} 個月")
    if json.dumps(h, ensure_ascii=False, sort_keys=True) == before:
        return "已是最新"
    h["updated"] = t.strftime("%Y/%m/%d %H:%M")
    save(path, h)
    return "、".join(notes) or "已更新"


def target_companies() -> list[dict]:
    """總表裡出現的公司，最新月份的優先"""
    status = load_json(STATUS_FILE, {})
    seen, out = set(), []
    for mk in status.get("months") or sorted((p.stem for p in RECORD_DIR.glob("*.json")), reverse=True):
        recs = load_json(RECORD_DIR / f"{mk}.json", [])
        for r in sorted(recs, key=lambda r: r["announce_time"], reverse=True):
            if r["co_id"] in seen:
                continue
            seen.add(r["co_id"])
            out.append({"co_id": r["co_id"], "co_name": r["co_name"], "market": r["market"]})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=60, help="最多執行幾分鐘")
    ap.add_argument("--only", help="只處理這些公司（逗號分隔），測試用")
    args = ap.parse_args()
    deadline = time.time() + args.minutes * 60
    HIST_DIR.mkdir(parents=True, exist_ok=True)

    t = now_tw()
    local = load_local_filings(roc_key(idx_of(t.year, t.month) - MONTHS))
    print(f"爬蟲申報表：{len(local)} 家公司")
    cos = target_companies()
    seen = {c["co_id"] for c in cos}
    cos += [{k: v for k, v in c.items() if k in ("co_id", "co_name", "market")}
            for c in sorted(local.values(), key=lambda c: c["co_id"]) if c["co_id"] not in seen]
    if args.only:
        want = args.only.split(",")
        cos = [c for c in cos if c["co_id"] in want] or [{"co_id": c, "co_name": "", "market": ""} for c in want]
    # 有現成申報表的排前面（不用問觀測站，很快）；其餘還沒有檔案的公司排最後，慢慢補
    cos.sort(key=lambda c: (c["co_id"] not in local, not (HIST_DIR / f"{c['co_id']}.json").exists()))
    print(f"圖表預先計算：{len(cos)} 家公司，最多 {args.minutes:g} 分鐘")
    for n, co in enumerate(cos, 1):
        if time.time() > deadline:
            print(f"時間到，完成 {n - 1} 家，剩下的下次繼續")
            break
        try:
            msg = update_company(co, deadline, local.get(co["co_id"]))
            if msg != "已是最新" or n % 100 == 0:
                print(f"[{n}/{len(cos)}] {co['co_id']} {co['co_name']}：{msg}", flush=True)
        except Exception as ex:
            print(f"[{n}/{len(cos)}] {co['co_id']} 失敗：{ex}", flush=True)


if __name__ == "__main__":
    main()

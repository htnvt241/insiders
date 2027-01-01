"""
內部人持股異動爬蟲（雲端版）

用法：
  python crawler/crawl.py                     # 自動模式：從上次進度接續抓到今天
  python crawler/crawl.py --start 115/09/01 --end 115/11/30
                                              # 回補模式：抓指定公告日期區間（不改變自動模式的進度）
  python crawler/crawl.py --only-days 1-18    # 只在每月 1~18 日執行，其他日期直接結束（排程用）

輸出（都在 data/ 目錄，網站直接讀取）：
  data/status.json             執行時間、上市/上櫃最新公告時間、已有資料的月份
  data/records/YYYMM.json      依「公告年月」分檔的符合條件公司清單（含網頁整理資料）；總表讀這裡
  data/filings/YYYMM.json      依「公告年月」分檔，每一份抓到的申報表完整內容（所有人、所有欄位、所有股票種類）
"""

import argparse
import csv
import json
import random
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from insider_parser import analyze, detail_url, fetch_detail_html  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
RECORD_DIR = DATA_DIR / "records"
FILING_DIR = DATA_DIR / "filings"        # 每一份申報表的完整內容（不論是否符合條件），供日後新功能使用
STATUS_FILE = DATA_DIR / "status.json"
FAILED_FILE = DATA_DIR / "failed.json"   # 抓取失敗、待下次補抓的明細
VOL_CSV = ROOT / "vol_condition.csv"

SEARCH_URL = "https://mopsov.twse.com.tw/mops/web/ezsearch_query"
MARKETS = [("sii", "上市"), ("otc", "上櫃")]
DELAY_MIN, DELAY_MAX = 1.0, 1.5
TW = timezone(timedelta(hours=8))


# ── 日期工具（民國年） ─────────────────────────────────────────────────
def today_tw() -> date:
    return datetime.now(TW).date()


def roc_to_date(s: str) -> date:
    y, m, d = s.strip().split(" ")[0].split("/")
    return date(int(y) + 1911, int(m), int(d))


def date_to_roc(d: date) -> str:
    return f"{d.year - 1911}/{d.month:02d}/{d.day:02d}"


def roc_dt(s: str) -> datetime:
    """'115/12/03 16:58:10' → datetime（可比較大小）"""
    s = s.strip()
    dpart, _, tpart = s.partition(" ")
    d = roc_to_date(dpart)
    h, mi, se = (tpart or "00:00:00").split(":")
    return datetime(d.year, d.month, d.day, int(h), int(mi), int(se))


# ── 讀寫檔案 ───────────────────────────────────────────────────────────
def load_json(path: Path, default):
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return default


def save_json(path: Path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")


def load_vol_set() -> set[str] | None:
    """有 vol_condition.csv → 回傳公司代號 set；沒有 → None（代表全部都抓）。"""
    if not VOL_CSV.exists():
        print("找不到 vol_condition.csv，全部上市櫃股票都會抓取")
        return None
    for enc in ("cp950", "utf-8-sig"):
        try:
            with open(VOL_CSV, encoding=enc, newline="") as f:
                rows = list(csv.reader(f))[1:]
            codes = {r[0].strip() for r in rows if r and r[0].strip()}
            print(f"已載入 vol_condition.csv：{len(codes)} 家公司")
            return codes
        except UnicodeDecodeError:
            continue
    print("vol_condition.csv 無法讀取，全部上市櫃股票都會抓取")
    return None


# ── 觀測站查詢 ─────────────────────────────────────────────────────────
def _post(url: str, data: dict) -> str:
    req = urllib.request.Request(
        url, data=urllib.parse.urlencode(data).encode(),
        headers={"User-Agent": "Mozilla/5.0",
                 "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"})
    return urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "replace")


def search_day(typek: str, day: date, strict: bool = False) -> list[dict]:
    """查詢某市場某一天的「內部人持股異動」公告。strict=True 時重試仍失敗會丟出錯誤（不默默回傳空清單）。"""
    roc = date_to_roc(day)
    payload = dict(step="00", RADIO_CM="1", TYPEK=typek, CO_MARKET="", CO_ID="",
                   PRO_ITEM="", SUBJECT="內部人持股異動", SDATE=roc, EDATE=roc,
                   lang="TW", AN="")
    for attempt in range(4):
        try:
            text = _post(SEARCH_URL, payload).strip().lstrip("﻿").strip()
            if "查詢過於頻繁" in text:
                raise RuntimeError("查詢過於頻繁")
            j = json.loads(text)
            rows = j.get("data") or []
            if len(rows) >= 1000:
                print(f"  ⚠️ {roc} {typek} 搜尋結果達 1000 筆上限，可能漏抓")
            return [r for r in rows if "內部人持股異動" in r.get("AN_NAME", "")]
        except Exception as e:
            wait = 30 * (attempt + 1)
            print(f"  查詢失敗（{e}），{wait} 秒後重試...")
            time.sleep(wait)
    if strict:
        raise RuntimeError(f"{roc} {typek} 查詢失敗")
    print(f"  ✗ {roc} {typek} 查詢失敗，略過")
    return []


def to_announcement(r: dict, market: str) -> dict | None:
    m = re.search(r"year=(\d+)&month=(\d+)", r.get("HYPERLINK", ""))
    if not m:
        return None
    return {
        "co_id": r["COMPANY_ID"].strip(),
        "co_name": r["COMPANY_NAME"].strip(),
        "market": market,
        "industry": r.get("CODE_NAME", ""),
        "announce_time": f"{r['CDATE']} {r['CTIME']}",
        "subject": r.get("SUBJECT", ""),
        "data_year": int(m.group(1)),
        "data_month": int(m.group(2)),
    }


# ── 主流程 ─────────────────────────────────────────────────────────────
def save_result(month_file, a: dict, result: dict) -> bool:
    """把一份申報表的分析結果寫進 data/filings 與 data/records（month_file(資料夾, 公告年月) 回傳該月的 list）。
    符合條件01～04 回傳 True。crawler/newcomers.py 補抓新進名單公司時也用這裡，格式才會一致。"""
    rid = f"{a['co_id']}-{a['data_year']}{a['data_month']:02d}"
    mk = month_key(a["announce_time"])
    src = detail_url(a["co_id"], a["data_year"], a["data_month"])
    # 完整申報表：每一份都存（同一家公司同一資料月份只留最新一份）
    filings = month_file(FILING_DIR, mk)
    filings[:] = [f for f in filings if f["id"] != rid]
    filings.append({"id": rid, **a, "rows": result["rows"], "src_url": src})
    # 移除同一家公司同一資料月份的舊紀錄（更正公告會取代舊的）
    recs = month_file(RECORD_DIR, mk)
    recs[:] = [r for r in recs if r["id"] != rid]
    if not result["conditions"]:
        return False
    recs.append({
        "id": rid,
        **a,
        "net": {str(k): v for k, v in result["net"].items()},
        "conditions": result["conditions"],
        "summary": result["summary"],
        "tidy": [{"label": p["label"], "before": p["before"], "inc": p["inc"],
                  "dec": p["dec"], "after": p["after"]} for p in result["tidy"]],
        "rest": result["rest"],
        "src_url": src,
    })
    return True


def month_key(announce_time: str) -> str:
    """'115/12/03 16:58:10' → '11512'"""
    y, mth = announce_time.split("/")[:2]
    return f"{int(y)}{int(mth):02d}"


def crawl(start: date, end: date, last_times: dict | None):
    """
    抓取公告日期 start~end 的資料。
    last_times：自動模式傳入 {'sii': '115/12/03 16:58:10', ...}，早於等於這個時間的公告略過。
    回傳更新後的 last_times。
    """
    vol_set = load_vol_set()
    new_last = dict(last_times or {})
    todo = []
    for typek, market in MARKETS:
        last = (last_times or {}).get(typek) or ""
        last_dt = roc_dt(last) if last else None
        d = start
        while d <= end:
            rows = search_day(typek, d)
            if rows:
                print(f"{market} {date_to_roc(d)}：{len(rows)} 筆公告")
            for r in rows:
                ann = to_announcement(r, market)
                if not ann:
                    continue
                t = roc_dt(ann["announce_time"])
                if last_dt and t <= last_dt:
                    continue
                cur = new_last.get(typek)
                if not cur or t > roc_dt(cur):
                    new_last[typek] = ann["announce_time"]
                todo.append(ann)
            d += timedelta(days=1)
            time.sleep(random.uniform(0.5, 1.0))

    # 加入上次沒抓成功的明細（data/failed.json），這次再試一次
    prev_failed = load_json(FAILED_FILE, [])
    if prev_failed:
        print(f"加入上次失敗、待補抓的明細：{len(prev_failed)} 筆")
        todo.extend(prev_failed)

    # 同一家公司同一資料月份只保留最新一筆公告（例如更正後重新公告）
    latest = {}
    for a in todo:
        k = (a["co_id"], a["data_year"], a["data_month"])
        if k not in latest or roc_dt(a["announce_time"]) > roc_dt(latest[k]["announce_time"]):
            latest[k] = a
    todo = sorted(latest.values(), key=lambda a: roc_dt(a["announce_time"]))

    skipped_fin = [a for a in todo if "金融保險" in a["industry"]]
    todo = [a for a in todo if "金融保險" not in a["industry"]]
    if vol_set is not None:
        before = len(todo)
        todo = [a for a in todo if a["co_id"] in vol_set]
        print(f"成交量清單過濾：{before} → {len(todo)} 筆（另略過金融保險業 {len(skipped_fin)} 筆）")

    files: dict[tuple, list] = {}

    def month_file(folder: Path, mk: str) -> list:
        if (folder, mk) not in files:
            files[(folder, mk)] = load_json(folder / f"{mk}.json", [])
        return files[(folder, mk)]

    def flush():
        for (folder, mk), recs in files.items():
            recs.sort(key=lambda r: roc_dt(r["announce_time"]), reverse=True)
            save_json(folder / f"{mk}.json", recs)

    def process(a: dict, label: str) -> bool:
        """抓一筆明細並更新紀錄；成功回傳 True。"""
        nonlocal matched
        print(f"{label} {a['co_id']} {a['co_name']} {a['announce_time']}", end="", flush=True)
        try:
            result = analyze(fetch_detail_html(a["co_id"], a["data_year"], a["data_month"]))
        except Exception as e:
            print(f" → 失敗（{e}）")
            return False
        if save_result(month_file, a, result):
            matched += 1
            print(f" → ★ {result['conditions']} {result['summary']}")
        else:
            print(" → 不符合")
        return True

    print(f"\n開始抓取明細：共 {len(todo)} 筆")
    matched = 0
    failed = []
    for i, a in enumerate(todo, 1):
        if not process(a, f"[{i}/{len(todo)}]"):
            failed.append(a)
        if i % 30 == 0:
            flush()
        time.sleep(random.uniform(DELAY_MIN, DELAY_MAX))

    # 失敗的等 1 分鐘後再試一次
    if failed:
        print(f"\n有 {len(failed)} 筆失敗，1 分鐘後重試...")
        time.sleep(60)
        retry, failed = failed, []
        for i, a in enumerate(retry, 1):
            if not process(a, f"[重試 {i}/{len(retry)}]"):
                failed.append(a)
            time.sleep(random.uniform(DELAY_MIN * 2, DELAY_MAX * 2))

    flush()
    save_json(FAILED_FILE, failed)   # 仍失敗的留到下次執行補抓
    print(f"\n完成：{len(todo)} 筆明細，{matched} 家符合條件，"
          f"{len(failed)} 筆仍失敗（下次執行會再補抓）")
    return new_last


def update_status(last_times: dict | None):
    status = load_json(STATUS_FILE, {})
    status["run_time"] = datetime.now(TW).strftime("%Y/%m/%d %H:%M:%S")
    if last_times is not None:
        status["sii_last_time"] = last_times.get("sii", "")
        status["otc_last_time"] = last_times.get("otc", "")
    status["months"] = sorted((p.stem for p in RECORD_DIR.glob("*.json")), reverse=True)
    save_json(STATUS_FILE, status)


def auto_start(last: dict, today: date) -> date:
    """自動模式從哪一天開始抓：兩個市場中較早的進度日（同一天會靠時間過濾），沒有進度就從本月 1 日。
    排程只在每月 1~18 日跑，所以 1 日要接回上個月，19 日以後的申報才不會漏；最早只回到上個月 1 日。"""
    month_first = today.replace(day=1)
    starts = [roc_to_date(v) for v in last.values() if v]
    if len(starts) < 2:
        return month_first
    prev_first = (month_first - timedelta(days=1)).replace(day=1)
    return max(min(starts), prev_first)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", help="回補起日（民國年，例 115/09/01）")
    ap.add_argument("--end", help="回補迄日（民國年）")
    ap.add_argument("--only-days", help="只在每月這些日期執行，例 1-18")
    args = ap.parse_args()

    today = today_tw()
    if args.only_days:
        lo, hi = map(int, args.only_days.split("-"))
        if not (lo <= today.day <= hi):
            print(f"今天是 {today.day} 日，不在 {lo}~{hi} 日之間，不執行")
            return

    RECORD_DIR.mkdir(parents=True, exist_ok=True)
    # 順便更新公司清單（網站個股查詢的提示清單用）；失敗不影響爬蟲
    try:
        from companies import update_companies
        print(f"公司清單：{update_companies()} 家")
    except Exception as e:
        print(f"公司清單更新失敗（{e}），沿用舊清單")

    if args.start:
        start = roc_to_date(args.start)
        end = roc_to_date(args.end) if args.end else today
        print(f"【回補模式】{date_to_roc(start)} ~ {date_to_roc(end)}")
        crawl(start, min(end, today), None)
        update_status(None)
        return

    status = load_json(STATUS_FILE, {})
    last = {"sii": status.get("sii_last_time", ""), "otc": status.get("otc_last_time", "")}
    start = auto_start(last, today)
    print(f"【自動模式】{date_to_roc(start)} ~ {date_to_roc(today)}")
    new_last = crawl(start, today, last)
    update_status(new_last)


if __name__ == "__main__":
    main()

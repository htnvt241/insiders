"""
近 5 年觀測站申報表回補（長時間、可分段接續）

用法：
  python crawler/backfill.py --start 110/12/01 --end 115/08/31 --minutes 320
  python crawler/backfill.py --minutes 320          # 沿用上次記下的區間，從上次停下的地方接續

做法：
  - 依「公告月份」由新到舊一個月一個月抓；每個月先查詢觀測站當月每一天的公告，再逐份抓明細
  - 每份申報表完整保存（所有人、所有欄位、所有股票種類），另附條件判斷結果，方便日後分析
  - 時間到（--minutes）就存檔結束，下次執行從同一個月接著抓，已抓過的申報表不會重抓
  - 範圍和每日爬蟲相同：只抓 vol_condition.csv 名單上的公司、略過金融保險業

輸出（不動網站讀的 data/，避免和每日爬蟲搶同一批檔案）：
  archive/filings/YYYMM.json.gz   依公告年月分檔，每份申報表一筆（gzip 壓縮的 JSON 陣列）
  archive/progress.json           回補區間、已完成月份、仍失敗待補的申報表

注意：更正公告可能落在之後的月份，同一個 id（公司-資料年月）可能出現在兩個月份檔裡；
     分析時以 announce_time 最新的那份為準。
"""

import argparse
import gzip
import json
import random
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from crawl import (MARKETS, ROOT, TW, date_to_roc, load_json, load_vol_set,  # noqa: E402
                   month_key, roc_dt, roc_to_date, save_json, search_day, to_announcement)
from insider_parser import analyze, detail_url, fetch_detail_html  # noqa: E402

ARCHIVE_DIR = ROOT / "archive"
FILING_DIR = ARCHIVE_DIR / "filings"
PROGRESS_FILE = ARCHIVE_DIR / "progress.json"
DELAY_MIN, DELAY_MAX = 1.0, 1.5
FLUSH_EVERY = 30


# ── 檔案 ───────────────────────────────────────────────────────────────
def gz_path(mk: str) -> Path:
    return FILING_DIR / f"{mk}.json.gz"


def load_month(mk: str) -> list:
    p = gz_path(mk)
    if not p.exists():
        return []
    with gzip.open(p, "rt", encoding="utf-8") as f:
        return json.load(f)


def save_month(mk: str, filings: list):
    filings.sort(key=lambda r: roc_dt(r["announce_time"]), reverse=True)
    FILING_DIR.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(filings, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    # mtime=0：內容沒變時壓縮檔也一模一樣，git 不會多一次變動
    with open(gz_path(mk), "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", mtime=0) as gz:
        gz.write(raw)


# ── 月份工具 ───────────────────────────────────────────────────────────
def months_desc(start: date, end: date) -> list[tuple[date, date]]:
    """start~end 切成每個月一段，由新到舊。"""
    out = []
    d = date(end.year, end.month, 1)
    while d >= date(start.year, start.month, 1):
        nxt = date(d.year + (d.month == 12), d.month % 12 + 1, 1)
        out.append((max(d, start), min(nxt - timedelta(days=1), end)))
        d = date(d.year - (d.month == 1), (d.month - 2) % 12 + 1, 1)
    return out


def mk_of(d: date) -> str:
    return f"{d.year - 1911}{d.month:02d}"


# ── 主流程 ─────────────────────────────────────────────────────────────
class TimeUp(Exception):
    pass


class SearchFailed(Exception):
    pass


def fetch_one(a: dict) -> dict:
    rid = f"{a['co_id']}-{a['data_year']}{a['data_month']:02d}"
    result = analyze(fetch_detail_html(a["co_id"], a["data_year"], a["data_month"]))
    return {"id": rid, **a, "rows": result["rows"],
            "net": {str(k): v for k, v in result["net"].items()},
            "conditions": result["conditions"], "summary": result["summary"],
            "src_url": detail_url(a["co_id"], a["data_year"], a["data_month"])}


def store(filings: list, rec: dict):
    filings[:] = [f for f in filings if not (f["id"] == rec["id"]
                                             and f["announce_time"] == rec["announce_time"])]
    filings.append(rec)


def search_month(first: date, last: date, vol_set, deadline: float) -> list[dict]:
    todo = []
    for typek, market in MARKETS:
        d = first
        while d <= last:
            if time.time() > deadline:
                raise TimeUp
            try:
                rows = search_day(typek, d, strict=True)
            except RuntimeError as e:
                raise SearchFailed(str(e))
            for r in rows:
                ann = to_announcement(r, market)
                if ann:
                    todo.append(ann)
            d += timedelta(days=1)
            time.sleep(random.uniform(0.5, 1.0))
    latest = {}
    for a in todo:                       # 同一家公司同一資料月份，當月只留最新一份公告
        k = (a["co_id"], a["data_year"], a["data_month"])
        if k not in latest or roc_dt(a["announce_time"]) > roc_dt(latest[k]["announce_time"]):
            latest[k] = a
    todo = [a for a in latest.values() if "金融保險" not in a["industry"]]
    if vol_set is not None:
        todo = [a for a in todo if a["co_id"] in vol_set]
    return sorted(todo, key=lambda a: roc_dt(a["announce_time"]))


def run_month(first: date, last: date, vol_set, deadline: float, progress: dict) -> int:
    """抓完一個月回傳抓到的份數；時間不夠會丟 TimeUp（已抓的都先存好）。"""
    mk = mk_of(first)
    print(f"\n== {mk}（{date_to_roc(first)} ~ {date_to_roc(last)}）查詢公告...")
    todo = search_month(first, last, vol_set, deadline)
    filings = load_month(mk)
    have = {(f["id"], f["announce_time"]) for f in filings}
    todo = [a for a in todo
            if (f"{a['co_id']}-{a['data_year']}{a['data_month']:02d}", a["announce_time"]) not in have]
    print(f"   {len(todo)} 份待抓（已存 {len(filings)} 份）")

    got, failed, dirty = 0, [], 0
    try:
        for i, a in enumerate(todo, 1):
            if time.time() > deadline:
                raise TimeUp
            try:
                store(filings, fetch_one(a))
                got += 1
                dirty += 1
            except Exception as e:
                print(f"   [{i}/{len(todo)}] {a['co_id']} {a['co_name']} 失敗（{e}）")
                failed.append(a)
            if dirty >= FLUSH_EVERY:
                save_month(mk, filings)
                dirty = 0
            time.sleep(random.uniform(DELAY_MIN, DELAY_MAX))
        if failed:                                  # 失敗的等 1 分鐘再試一次
            print(f"   {len(failed)} 份失敗，1 分鐘後重試")
            time.sleep(60)
            retry, failed = failed, []
            for a in retry:
                try:
                    store(filings, fetch_one(a))
                    got += 1
                except Exception:
                    failed.append(a)
                time.sleep(random.uniform(DELAY_MIN * 2, DELAY_MAX * 2))
    finally:
        save_month(mk, filings)
    # 仍失敗的留到最後再補（時間不夠中斷時，這批下次會因「還沒抓」而重抓，不必另記）
    progress["failed"].extend(failed)
    print(f"   {mk} 完成：本次抓 {got} 份，月份檔共 {len(filings)} 份，失敗 {len(failed)} 份")
    return got


def retry_failed(progress: dict, deadline: float) -> int:
    left, got = [], 0
    for a in progress["failed"]:
        if time.time() > deadline:
            left.append(a)
            continue
        mk = month_key(a["announce_time"])
        try:
            rec = fetch_one(a)
            filings = load_month(mk)
            store(filings, rec)
            save_month(mk, filings)
            got += 1
        except Exception:
            a["tries"] = a.get("tries", 1) + 1
            if a["tries"] <= 5:                     # 試 5 次都失敗就放棄，記在 gave_up
                left.append(a)
            else:
                progress.setdefault("gave_up", []).append(a)
        time.sleep(random.uniform(DELAY_MIN * 2, DELAY_MAX * 2))
    progress["failed"] = left
    return got


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", help="回補起日（民國年，例 110/12/01）；空白 = 沿用上次")
    ap.add_argument("--end", help="回補迄日（民國年，例 115/08/31）；空白 = 沿用上次")
    ap.add_argument("--minutes", type=float, default=320, help="這次最多跑幾分鐘")
    args = ap.parse_args()

    t0 = time.time()
    deadline = t0 + args.minutes * 60
    progress = load_json(PROGRESS_FILE, {})
    if args.start or args.end:
        if not (args.start and args.end):
            sys.exit("--start 和 --end 要一起給")
        if (progress.get("start"), progress.get("end")) != (args.start, args.end):
            print(f"設定新的回補區間 {args.start} ~ {args.end}（已完成的月份保留）")
        progress["start"], progress["end"] = args.start, args.end
    if not progress.get("start"):
        sys.exit("還沒設定回補區間，請給 --start 和 --end")
    progress.setdefault("done_months", [])
    progress.setdefault("failed", [])

    start, end = roc_to_date(progress["start"]), roc_to_date(progress["end"])
    vol_set = load_vol_set()
    months = months_desc(start, end)
    total_got, finished = 0, False
    try:
        for first, last in months:
            mk = mk_of(first)
            if mk in progress["done_months"]:
                continue
            total_got += run_month(first, last, vol_set, deadline, progress)
            progress["done_months"].append(mk)
            save_progress(progress)
        if progress["failed"]:
            print(f"\n補抓先前失敗的 {len(progress['failed'])} 份...")
            total_got += retry_failed(progress, deadline)
        finished = not progress["failed"]
    except TimeUp:
        print("\n時間到，先存檔，下次接著抓")
    except SearchFailed as e:
        # 查詢一直失敗（可能被觀測站暫時封鎖）：這個月不標記完成，下次整個月重查
        print(f"\n{e}，這個月下次重新查詢")

    progress["finished"] = finished
    save_progress(progress)
    left = [mk_of(f) for f, _ in months if mk_of(f) not in progress["done_months"]]
    print(f"\n本次抓 {total_got} 份，耗時 {(time.time() - t0) / 60:.0f} 分鐘；"
          f"剩 {len(left)} 個月、{len(progress['failed'])} 份待補")

    # 給工作流程判斷要不要自動接下一段：沒做完、而且這次有進度才接（避免觀測站封鎖時無限重跑）
    out = Path(__file__).resolve().parent.parent / ".backfill_next"
    if not finished and total_got > 0:
        out.write_text("continue\n")


def save_progress(progress: dict):
    progress["updated"] = datetime.now(TW).strftime("%Y/%m/%d %H:%M:%S")
    save_json(PROGRESS_FILE, progress)


if __name__ == "__main__":
    main()

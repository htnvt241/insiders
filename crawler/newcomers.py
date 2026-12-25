"""
成交量名單新進公司補抓：名單每月換新後，把「名單上、但還沒抓過」的公司近 5 年申報表補齊

為什麼要有：每日爬蟲只抓名單上的公司；5 年回補（backfill.py）也是用當時的名單抓的。
名單換新後新加入的公司，過去的申報表都沒有，總表、圖表、多空信號就看不到它們的歷史。

做法：
  (1) 找缺口：名單上每家公司（金融保險除外），從 110/12 到上個月，哪些「公告月份」一份申報表都沒有
      （名單上的公司幾乎每個月都會申報；上市櫃前、停牌等真的沒申報的月份，查過一次就記下，不再重查）
  (2) 有缺口的公司：向觀測站查「這家公司」從第一個缺口月份到今天的公告（一次查一年），還沒存過的才抓明細。
      分兩輪：先只補總表的月份（115/09 以後，約 1 小時），補到就先存檔、更新總表和圖表；第二輪才補 5 年舊資料
  (3) 存檔：公告在 115/08 以前的存 archive/filings（和 5 年回補同一格式）；
      115/09 以後的是總表的月份，先放在暫存檔，最後用 --merge 寫進 data/filings、data/records
  已抓過的公司記在 archive/newcomers.json，下個月只補真正新的缺口；被移出名單的公司，舊資料一律保留

不擋每日爬蟲（robert 最在意當天看到申報）：
  - 每月 1～18 日 11:00、15:00、20:00 前後（10:45～12:15、14:45～16:15、19:45～21:15）暫停，不和爬蟲同時向觀測站查詢
  - 寫 data/ 的步驟只有最後幾秒（--merge），也避開上面的時段；在最新的 main 上合併、推不上去就重拉重做，
    不會蓋掉爬蟲剛存的申報，也不會讓爬蟲存檔時撞到

用法：
  python crawler/newcomers.py --minutes 240 --pending 暫存檔     # 找缺口、補抓（時間到先存檔，下次接續）
  python crawler/newcomers.py --wait                             # 爬蟲時段就等到結束
  python crawler/newcomers.py --merge 暫存檔                     # 把暫存的總表月份申報寫進 data/
  python crawler/newcomers.py --dry-run                          # 只列出缺口，不連觀測站
"""
import argparse
import json
import random
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from backfill import load_month, mk_of, save_month, store  # noqa: E402
from crawl import (DATA_DIR, FILING_DIR, ROOT, TW, load_json, load_vol_set, month_key,  # noqa: E402
                   roc_dt, roc_to_date, save_json, save_result, to_announcement)
from history import search_company  # noqa: E402
from insider_parser import analyze, detail_url, fetch_detail_html  # noqa: E402

ARCHIVE_DIR = ROOT / "archive"
STATE_FILE = ARCHIVE_DIR / "newcomers.json"
PROGRESS_FILE = ARCHIVE_DIR / "progress.json"        # 5 年回補的區間（起日 110/12/01、迄日 115/08/31）
COMPANIES = DATA_DIR / "companies.json"
NEXT_FLAG = ROOT / ".newcomers_next"                 # 還沒補完：工作流程自動接下一段
CHARTS_FLAG = ROOT / ".newcomers_charts"             # 補完了而且有新申報：工作流程觸發 history 重算圖表與信號
DELAY_MIN, DELAY_MAX = 1.0, 1.5
FLUSH_EVERY = 100                                    # 每抓幾份存一次 archive（存檔要重新壓縮好幾個月份檔）
CRAWL_DAYS = range(1, 19)                            # 每日爬蟲執行的日期（crawl.yml）
QUIET = [((10, 45), (12, 15)), ((14, 45), (16, 15)), ((19, 45), (21, 15))]   # 爬蟲前後暫停的時段（台灣時間）


class TimeUp(Exception):
    pass


class SearchDown(Exception):
    """觀測站一直查不到（例如 2026/12/25 清晨連線逾時）：先存檔，以失敗結束讓 GitHub 寄信，每月 8 日的排程會再補"""


def now_tw() -> datetime:
    return datetime.now(TW).replace(tzinfo=None)


def wait_for_crawl(deadline: float):
    """爬蟲時段就等到時段結束；等不到就丟 TimeUp（先存檔結束，下次接續）"""
    t = now_tw()
    if t.day not in CRAWL_DAYS:
        return
    for (h1, m1), (h2, m2) in QUIET:
        a, b = t.replace(hour=h1, minute=m1, second=0), t.replace(hour=h2, minute=m2, second=0)
        if a <= t < b:
            secs = (b - t).total_seconds()
            if time.time() + secs > deadline:
                raise TimeUp
            print(f"   每日爬蟲時段，暫停到 {h2:02d}:{m2:02d}", flush=True)
            time.sleep(secs)
            return


def months_between(first: date, last: date) -> list[str]:
    out, d = [], date(first.year, first.month, 1)
    while d <= last:
        out.append(mk_of(d))
        d = date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    return out


def mk_first_day(mk: str) -> date:
    return date(int(mk[:-2]) + 1911, int(mk[-2:]), 1)


# ── 手上已有的申報表 ──────────────────────────────────────────────────────
class Have:
    """已存的申報：(id, 公告月份) → 最新的公告時間。同一個月份已有同樣或更新的公告就不再抓"""
    def __init__(self):
        self.t: dict[tuple, datetime] = {}

    def add(self, rid: str, announce_time: str):
        k, t = (rid, month_key(announce_time)), roc_dt(announce_time)
        if k not in self.t or t > self.t[k]:
            self.t[k] = t

    def __contains__(self, a: dict) -> bool:
        t = self.t.get((rid_of(a), month_key(a["announce_time"])))
        return t is not None and t >= roc_dt(a["announce_time"])


def local_index() -> tuple[dict[str, set], Have]:
    """({公司: {有申報表的公告月份}}, 已存的申報)：archive/filings 加 data/filings"""
    months, have = {}, Have()
    filings = [f for p in sorted((ARCHIVE_DIR / "filings").glob("*.json.gz")) for f in load_month(p.name.split(".")[0])]
    filings += [f for p in sorted(FILING_DIR.glob("*.json")) for f in load_json(p, [])]
    for f in filings:
        months.setdefault(f["co_id"], set()).add(month_key(f["announce_time"]))
        have.add(f["id"], f["announce_time"])
    return months, have


def find_gaps(vol_set: set, companies: dict, state: dict, start: date, today: date) -> dict[str, str]:
    """{公司: 第一個要補的公告月份}；名單上、非金融、有月份沒有申報表且這些月份還沒查過的公司"""
    complete = months_between(start, today.replace(day=1) - timedelta(days=1))   # 到上個月
    months, _ = local_index()
    gaps = {}
    for co in sorted(vol_set):
        info = companies.get(co)
        if not info or "金融保險" in info["industry"]:
            continue
        checked = state["checked"].get(co)
        checked_mk = mk_of(roc_to_date(checked)) if checked else ""
        miss = [m for m in complete if m not in months.get(co, set()) and m >= checked_mk]
        if miss:
            gaps[co] = miss[0]
    return gaps


# ── 補抓 ─────────────────────────────────────────────────────────────────
def search_all(co: str, market: str, first: date, today: date, deadline: float) -> list[dict]:
    """這家公司 first～today 的公告；同一資料月份在同一個公告月份只留最新一份（和每日爬蟲、5 年回補相同）"""
    anns, s = [], first
    while s <= today:
        wait_for_crawl(deadline)
        e = min(date(s.year + 1, s.month, 1) - timedelta(days=1), today)   # 觀測站一次最多查約 1 年
        for r in search_company(co, s, e):
            a = to_announcement(r, market)
            if a and a["co_id"] == co:
                anns.append(a)
        s = e + timedelta(days=1)
        time.sleep(random.uniform(0.6, 1.0))
    latest = {}
    for a in anns:
        k = (month_key(a["announce_time"]), a["data_year"], a["data_month"])
        if k not in latest or roc_dt(a["announce_time"]) > roc_dt(latest[k]["announce_time"]):
            latest[k] = a
    return sorted(latest.values(), key=lambda a: roc_dt(a["announce_time"]), reverse=True)


def rid_of(a: dict) -> str:
    return f"{a['co_id']}-{a['data_year']}{a['data_month']:02d}"


def run(args):
    t0 = time.time()
    deadline = t0 + args.minutes * 60
    vol_set = load_vol_set()
    if not vol_set:
        sys.exit("讀不到 vol_condition.csv，不補抓")
    companies = {c[0]: {"name": c[1], "market": c[2], "industry": c[3]} for c in load_json(COMPANIES, [])}
    if len(companies) < 1500:
        sys.exit(f"data/companies.json 只有 {len(companies)} 家，看起來不對，不補抓")
    progress = load_json(PROGRESS_FILE, {})
    start, archive_end = roc_to_date(progress["start"]), roc_to_date(progress["end"])
    archive_end_mk = mk_of(archive_end)
    state = load_json(STATE_FILE, {})
    state.setdefault("checked", {})
    state.setdefault("failed", [])
    today = now_tw().date()

    gaps = find_gaps(vol_set, companies, state, start, today)
    if args.only:
        gaps = {co: mk for co, mk in gaps.items() if co in args.only.split(",")}
    retry = [a for a in state["failed"] if a["co_id"] in vol_set]
    print(f"名單 {len(vol_set)} 家；要補的公司 {len(gaps)} 家，上次失敗待補 {len(retry)} 份")
    for co, mk in list(gaps.items())[:300]:
        print(f"  {co} {companies[co]['name']}：從 {mk} 起")
    if args.dry_run:
        return

    _, have = local_index()
    pending = load_json(Path(args.pending), [])                # 總表月份（115/09 以後）的申報，最後 --merge 才寫進 data/
    for x in pending:
        have.add(rid_of(x["a"]), x["a"]["announce_time"])
    archive: dict[str, list] = {}
    dirty = set()
    unsaved = 0

    def flush():
        nonlocal unsaved
        unsaved = 0
        for mk in dirty:
            save_month(mk, archive[mk])
        dirty.clear()
        save_json(Path(args.pending), pending)

    def fetch(a: dict) -> bool:
        wait_for_crawl(deadline)
        try:
            result = analyze(fetch_detail_html(a["co_id"], a["data_year"], a["data_month"]))
        except Exception as e:
            print(f"   {a['co_id']} {a['announce_time']} 失敗（{e}）")
            return False
        mk = month_key(a["announce_time"])
        if mk <= archive_end_mk:
            if mk not in archive:
                archive[mk] = load_month(mk)
            store(archive[mk], {"id": rid_of(a), **a, "rows": result["rows"],
                                "net": {str(k): v for k, v in result["net"].items()},
                                "conditions": result["conditions"], "summary": result["summary"],
                                "src_url": detail_url(a["co_id"], a["data_year"], a["data_month"])})
            dirty.add(mk)
        else:
            pending[:] = [x for x in pending if not (rid_of(x["a"]) == rid_of(a) and month_key(x["a"]["announce_time"]) == mk)]
            pending.append({"a": a, "result": {**result, "net": {str(k): v for k, v in result["net"].items()}}})
        have.add(rid_of(a), a["announce_time"])
        nonlocal unsaved
        unsaved += 1
        if unsaved >= FLUSH_EVERY:
            flush()
        return True

    got, failed, finished, early, down = 0, [], False, False, False
    recent_start = archive_end + timedelta(days=1)

    def company(co: str, first: date) -> tuple[int, int]:
        """查 first～今天的公告，還沒存過的抓明細；回傳 (公告份數, 補抓份數)"""
        nonlocal got
        for attempt in range(4):                              # 觀測站暫時連不上：等 10 分鐘再試，最多約 30 分鐘
            try:
                anns = search_all(co, companies[co]["market"], first, today, deadline)
                break
            except TimeUp:
                raise
            except Exception as e:
                if attempt == 3 or time.time() + 600 > deadline:
                    raise SearchDown(f"{co} 公告查詢一直失敗（{e}）")
                print(f"   {co} 公告查詢失敗（{e}），10 分鐘後再試", flush=True)
                time.sleep(600)
        n_got = 0
        for a in anns:
            if a in have:
                continue
            if time.time() > deadline:
                raise TimeUp
            if fetch(a):
                n_got += 1
                got += 1
            else:
                failed.append(a)
            time.sleep(random.uniform(DELAY_MIN, DELAY_MAX))
        return len(anns), n_got

    try:
        # 第一輪：只補總表月份（115/09 以後），約 1 小時；有補到就先結束這一段，
        # 讓總表、圖表先出現這些公司，5 年的舊資料下一段再補
        for n, co in enumerate(gaps, 1):
            n_ann, n_got = company(co, recent_start)
            if n_got:
                print(f"[總表月份 {n}/{len(gaps)}] {co} {companies[co]['name']}：公告 {n_ann} 份，補抓 {n_got} 份", flush=True)
        if got:
            early = True
            raise TimeUp
        # 第二輪：近 5 年
        for n, (co, first_mk) in enumerate(gaps.items(), 1):
            n_ann, n_got = company(co, max(start, mk_first_day(first_mk)))
            state["checked"][co] = f"{today.year - 1911}/{today.month:02d}/{today.day:02d}"
            print(f"[{n}/{len(gaps)}] {co} {companies[co]['name']}：公告 {n_ann} 份，補抓 {n_got} 份", flush=True)
        left = []
        for a in retry:                                         # 先前失敗的，再試一次（最多 5 次）
            if time.time() > deadline:
                left.append(a)
                continue
            if a in have:
                continue
            if fetch(a):
                got += 1
            else:
                a["tries"] = a.get("tries", 1) + 1
                (left if a["tries"] <= 5 else state.setdefault("gave_up", [])).append(a)
            time.sleep(random.uniform(DELAY_MIN * 2, DELAY_MAX * 2))
        state["failed"] = left + failed
        finished = True
    except SearchDown as e:
        print(f"\n::error::{e}；已補的先存檔，下次執行會從這家公司接著補")
        state["failed"] = state["failed"] + failed
        down = True
    except TimeUp:
        print("\n總表月份補完，先存檔、更新總表，5 年舊資料下一段接著補" if early else "\n時間到，先存檔，下次接著補")
        state["failed"] = state["failed"] + failed
    finally:
        flush()
        if got:
            state["charts_due"] = True                          # 分好幾段補時，總表月份補完、全部補完時才觸發
        state["updated"] = now_tw().strftime("%Y/%m/%d %H:%M:%S")
        save_json(STATE_FILE, state)

    print(f"\n本次補抓 {got} 份（總表月份暫存 {len(pending)} 份），耗時 {(time.time() - t0) / 60:.0f} 分鐘；"
          f"{'全部完成' if finished else '還沒做完'}，失敗待補 {len(state['failed'])} 份")
    if not finished and got > 0:                               # 給工作流程判斷要不要自動接下一段
        NEXT_FLAG.write_text("continue\n")
    if (finished or early) and state.pop("charts_due", False):
        CHARTS_FLAG.write_text("charts\n")
        save_json(STATE_FILE, state)
    if down:
        sys.exit(1)


def merge(path: Path):
    """把暫存的總表月份申報寫進 data/filings、data/records（只加這些公司的，不動其他公司）"""
    pending = load_json(path, [])
    if not pending:
        print("沒有要寫進總表的申報")
        return
    files: dict[tuple, list] = {}

    def month_file(folder: Path, mk: str) -> list:
        if (folder, mk) not in files:
            files[(folder, mk)] = load_json(folder / f"{mk}.json", [])
        return files[(folder, mk)]

    matched = 0
    for x in pending:
        a, result = x["a"], x["result"]
        old = [f for f in month_file(FILING_DIR, month_key(a["announce_time"])) if f["id"] == rid_of(a)]
        if old and roc_dt(old[0]["announce_time"]) > roc_dt(a["announce_time"]):
            continue                                            # 每日爬蟲已存了更新的公告（更正），不蓋掉
        matched += save_result(month_file, a, result)
    for (folder, mk), recs in files.items():
        recs.sort(key=lambda r: roc_dt(r["announce_time"]), reverse=True)
        save_json(folder / f"{mk}.json", recs)
    print(f"寫進總表月份：申報表 {len(pending)} 份，其中符合條件 {matched} 份")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=240, help="這次最多跑幾分鐘")
    ap.add_argument("--pending", default=str(ROOT / ".newcomers_pending.json"), help="總表月份申報的暫存檔")
    ap.add_argument("--merge", help="把這個暫存檔寫進 data/")
    ap.add_argument("--dry-run", action="store_true", help="只列出缺口")
    ap.add_argument("--only", help="只補這些公司（逗號分隔），測試用")
    ap.add_argument("--wait", action="store_true", help="現在是爬蟲時段就等到結束（寫 data/ 之前用）")
    args = ap.parse_args()
    if args.wait:
        wait_for_crawl(float("inf"))
    elif args.merge:
        merge(Path(args.merge))
    else:
        run(args)


if __name__ == "__main__":
    main()

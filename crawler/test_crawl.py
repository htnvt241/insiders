"""測試自動模式的起始日與漏抓防護（不連觀測站）。用法：python crawler/test_crawl.py"""
import sys
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import crawl  # noqa: E402


def last(sii, otc):
    return {"sii": sii, "otc": otc}


class AutoStart(unittest.TestCase):
    def test_start(self):
        cases = [
            # 月中：從較早的市場接續
            (last("116/01/07 16:00:00", "116/01/06 09:00:00"), date(2027, 1, 8), date(2027, 1, 6)),
            # 每月 1 日、跨年：接回上個月的進度
            (last("115/12/16 12:30:56", "115/12/16 14:28:33"), date(2027, 1, 1), date(2026, 12, 16)),
            # 只有一個市場有新申報：另一個市場仍從舊進度補
            (last("116/01/01 10:00:00", "115/12/16 14:28:33"), date(2027, 1, 2), date(2026, 12, 16)),
            # 停很久：最早只回到上個月 1 日
            (last("115/09/10 10:00:00", "115/09/10 10:00:00"), date(2027, 1, 5), date(2026, 12, 1)),
            # 沒有進度：本月 1 日
            (last("", ""), date(2027, 1, 5), date(2027, 1, 1)),
            (last("115/12/16 12:30:56", ""), date(2027, 1, 5), date(2027, 1, 1)),
        ]
        for prog, today, want in cases:
            with self.subTest(prog=prog, today=today):
                self.assertEqual(crawl.auto_start(prog, today), want)

    def test_month_end_filing_is_fetched(self):
        """12/25 的申報，1/1 執行時要抓到；進度以前的（12/16 上午）不重抓。"""
        def row(co, d, t):
            return {"COMPANY_ID": co, "COMPANY_NAME": co, "CDATE": d, "CTIME": t,
                    "HYPERLINK": "x?year=115&month=11"}
        rows = {("sii", date(2026, 12, 25)): [row("1111", "115/12/25", "17:00:00")],
                ("sii", date(2026, 12, 16)): [row("2222", "115/12/16", "09:00:00")]}
        prog, today = last("115/12/16 12:30:56", "115/12/16 14:28:33"), date(2027, 1, 1)
        got = []
        with mock.patch.object(crawl, "search_day", lambda m, d, *a: rows.get((m, d), [])), \
             mock.patch.object(crawl, "load_vol_set", lambda: None), \
             mock.patch.object(crawl, "load_json", lambda p, default: default), \
             mock.patch.object(crawl, "save_json", lambda *a: None), \
             mock.patch.object(crawl, "fetch_detail_html", lambda co, *a: got.append(co) or ""), \
             mock.patch.object(crawl, "analyze",
                               lambda h: {"rows": [], "net": {}, "conditions": [], "summary": "", "tidy": [], "rest": []}), \
             mock.patch.object(crawl.time, "sleep", lambda s: None):
            new = crawl.crawl(crawl.auto_start(prog, today), today, prog)
        self.assertEqual(got, ["1111"])
        self.assertEqual(new["sii"], "115/12/25 17:00:00")


if __name__ == "__main__":
    unittest.main()

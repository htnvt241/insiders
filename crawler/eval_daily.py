"""
一次性評估用：抓一段期間每天上市＋上櫃每檔的 成交張數、成交金額（萬元）、收盤價（官方行情），
壓縮後存成 GitHub 的 git blob（不掛在任何分支上），印出 blob 的 SHA 供分析下載。
用法：python crawler/eval_daily.py 2022-01-01 2022-06-30
"""
import base64
import concurrent.futures as cf
import gzip
import json
import os
import sys
import time
import urllib.request
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vol_list as V  # noqa: E402


def table(j, code_names):
    for t in j.get("tables") or ([j] if j.get("fields") else []):
        f = [str(x).strip() for x in (t.get("fields") or [])]
        ci = next((i for i, x in enumerate(f) if x in code_names), None)
        vi = next((i for i, x in enumerate(f) if "成交股數" in x), None)
        ai = next((i for i, x in enumerate(f) if "成交金額" in x), None)
        pi = next((i for i, x in enumerate(f) if x in ("收盤價", "收盤")), None)
        if None not in (ci, vi, ai, pi) and t.get("data"):
            out = {}
            for r in t["data"]:
                v, a, p = V.num(r[vi]), V.num(r[ai]), V.num(r[pi])
                if v and a:
                    out[str(r[ci]).strip()] = [round(v / 1000), round(a / 1e4, 1), p]
            return out
    return {}


def twse(d):
    j = V.get_json("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX"
                   f"?date={d:%Y%m%d}&type=ALLBUT0999&response=json")
    time.sleep(3)
    return table(j, ("證券代號",)) if str(j.get("stat", "")).upper() == "OK" else {}


def tpex(d):
    j = V.get_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes"
                   f"?date={d:%Y/%m/%d}&type=EW&response=json")
    time.sleep(3)
    return table(j, ("代號", "證券代號"))


def main():
    s, e = date.fromisoformat(sys.argv[1]), date.fromisoformat(sys.argv[2])
    wd, d = [], s
    while d <= e:
        if d.weekday() < 5:
            wd.append(d)
        d += timedelta(days=1)
    with cf.ThreadPoolExecutor(2) as ex:
        a = ex.submit(lambda: [twse(x) for x in wd])
        b = ex.submit(lambda: [tpex(x) for x in wd])
        tw, tp = a.result(), b.result()
    out = {}
    for d, x, y in zip(wd, tw, tp):
        if not x and not y:
            continue
        if len(x) < 700 or len(y) < 500:
            raise SystemExit(f"{d} 資料不完整（上市 {len(x)}、上櫃 {len(y)}）")
        out[d.isoformat()] = {**y, **x}
    raw = gzip.compress(json.dumps(out, separators=(",", ":")).encode())
    print(f"交易日 {len(out)} 天，壓縮後 {len(raw) / 1e6:.1f} MB")
    req = urllib.request.Request(
        f"https://api.github.com/repos/{os.environ['GITHUB_REPOSITORY']}/git/blobs",
        data=json.dumps({"content": base64.b64encode(raw).decode(), "encoding": "base64"}).encode(),
        headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}", "Accept": "application/vnd.github+json"})
    sha = json.loads(urllib.request.urlopen(req, timeout=120).read())["sha"]
    print(f"BLOB {sys.argv[1]} {sys.argv[2]} {sha}")


if __name__ == "__main__":
    main()

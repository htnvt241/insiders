"""
用最新的整理規則，重新計算 data/records 裡已抓到的資料（整理規則修改後使用）。

用法：python crawler/recompute.py            # 全部月份
      python crawler/recompute.py 11509 11510  # 指定公告月份
"""
import random
import sys
import time

from crawl import RECORD_DIR, load_json, save_json
from insider_parser import analyze, fetch_detail_html


def main():
    months = sys.argv[1:] or sorted(p.stem for p in RECORD_DIR.glob("*.json"))
    for mk in months:
        path = RECORD_DIR / f"{mk}.json"
        recs = load_json(path, [])
        out, changed = [], 0
        for i, r in enumerate(recs, 1):
            try:
                res = analyze(fetch_detail_html(r["co_id"], r["data_year"], r["data_month"]))
            except Exception as e:
                print(f"[{mk} {i}/{len(recs)}] {r['co_id']} 失敗（{e}），保留原資料")
                out.append(r)
                continue
            new = {
                "net": {str(k): v for k, v in res["net"].items()},
                "conditions": res["conditions"],
                "summary": res["summary"],
                "tidy": [{"label": p["label"], "before": p["before"], "inc": p["inc"],
                          "dec": p["dec"], "after": p["after"]} for p in res["tidy"]],
                "rest": res["rest"],
            }
            diff = [k for k in new if new[k] != r.get(k)]
            if diff:
                changed += 1
                print(f"[{mk} {i}/{len(recs)}] {r['co_id']} {r['co_name']} 變更：{diff}"
                      f"  淨額 {r['net']} → {new['net']}  摘要 {r['summary']!r} → {new['summary']!r}")
            if new["conditions"]:
                out.append({**r, **new})
            else:
                print(f"  → {r['co_id']} 重算後不符合條件，移除")
            time.sleep(random.uniform(1.0, 1.5))
        save_json(path, out)
        print(f"== {mk}：{len(recs)} 筆，變更 {changed} 筆，保留 {len(out)} 筆")


if __name__ == "__main__":
    main()

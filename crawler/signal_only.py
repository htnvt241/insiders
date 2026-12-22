"""
產生 data/signal_only/YYYMM.json：不符合條件01～04、但有多空信號（例如只賣不買）的公司，總表會一起列出

  { "records": [格式同 data/records，conditions 是空的],
    "undecided": ["2330 台積電", ...],      # 淨賣出，但缺均價或股數，無法判斷「大額淨賣出」
    "bull_undecided": [...] }              # 淨買，但月營收還沒公布或缺股價，無法判斷兩個和營收有關的多方信號

來源是爬蟲存好的完整申報表 data/filings，不用連觀測站；每次整個重算，所以信號規則改了會自動跟上。
信號由 crawler/run_signals.js 執行網站的 assets/signals.js 判斷（需要 Node），要在 market.py、bull.py 之後執行。

用法：python crawler/signal_only.py
"""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from insider_parser import company_net, key_summary, merge_persons, rest_rows, tidy_rows  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT_DIR = DATA / "signal_only"


def load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def to_record(f: dict) -> dict:
    persons = merge_persons([r for r in f["rows"] if r["kind"] == "普通股"])
    return {**{k: v for k, v in f.items() if k not in ("rows", "src_url")},
            "net": {str(k): v for k, v in company_net(persons).items()},
            "conditions": [], "summary": key_summary(persons),
            "tidy": [{k: p[k] for k in ("label", "before", "inc", "dec", "after")} for p in tidy_rows(persons)],
            "rest": rest_rows(persons), "src_url": f["src_url"]}


def main():
    OUT_DIR.mkdir(exist_ok=True)
    market = load(DATA / "market.json")
    bull = load(DATA / "bull.json")
    for path in sorted((DATA / "filings").glob("*.json")):
        rec_path = DATA / "records" / path.name
        listed = {r["id"] for r in load(rec_path)} if rec_path.exists() else set()
        cands = [to_record(f) for f in load(path) if f["id"] not in listed]
        res = json.loads(subprocess.run(["node", str(Path(__file__).with_name("run_signals.js"))],
                                        input=json.dumps({"market": market, "bull": bull, "records": cands}),
                                        capture_output=True, text=True, encoding="utf-8", check=True).stdout)
        hits = [r for r, x in zip(cands, res) if x["signals"]]
        undecided = [f"{r['co_id']} {r['co_name']}" for r, x in zip(cands, res) if x["undecided"] and r not in hits]
        bull_undecided = [f"{r['co_id']} {r['co_name']}" for r, x in zip(cands, res) if x["bullUndecided"] and r not in hits]
        text = json.dumps({"records": hits, "undecided": undecided, "bull_undecided": bull_undecided}, ensure_ascii=False, indent=1)
        out = OUT_DIR / path.name
        if not out.exists() or out.read_text(encoding="utf-8") != text:
            out.write_text(text, encoding="utf-8")
        print(f"{path.stem}：總表 {len(listed)} 家，另有信號 {len(hits)} 家，缺資料無法判斷 {len(undecided)} 家、多方 {len(bull_undecided)} 家")


if __name__ == "__main__":
    main()

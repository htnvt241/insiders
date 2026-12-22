"""
產生 data/market.json：「大額淨賣出」信號需要的當月均價與已發行股數（申報表裡沒有這兩項）

  {
    "updated": "2026/12/22 17:00",
    "shares_date": 已發行股數的更新日（西元 2026/12/22）,
    "shares": { "2330": 25930380458, ... },            # 全部上市櫃公司最新的已發行普通股數（個股查詢用）
    "months": { "11511": { "2330": [當月均價, 已發行股數], ... } }   # 資料年月 → 有申報表的公司
  }

- 均價：直接用 data/history/代號.json 的當月均價（每日收盤平均），和「股價 vs 內部人買賣圖」同一套，所以要在 history.py 之後執行
- 已發行股數：證交所、櫃買中心的「公司基本資料」開放資料（只有最新值）。
  某個月份第一次寫入後就固定不變，之後增資、減資不會讓舊月份的信號跟著變
- 股數抓不到或筆數異常：沿用舊的股數，均價照樣更新，最後以失敗結束（GitHub 會寄信通知）

用法：python crawler/market.py
"""
import json
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILING_DIR = ROOT / "data" / "filings"          # 總表月份的所有申報表（不只符合條件的）
HIST_DIR = ROOT / "data" / "history"
OUT = ROOT / "data" / "market.json"
TW = timezone(timedelta(hours=8))

# (名稱, 網址, 代號欄位, 股數欄位, 最少應有幾家)
SOURCES = [
    ("上市", "https://openapi.twse.com.tw/v1/opendata/t187ap03_L",
     "公司代號", "已發行普通股數或TDR原股發行股數", 900),
    ("上櫃", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O",
     "SecuritiesCompanyCode", "IssueShares", 700),
]


def get_json(url: str):
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8-sig"))
        except Exception:
            if attempt == 2:
                raise
            time.sleep(15 * (attempt + 1))


def fetch_shares() -> dict[str, int]:
    out = {}
    for name, url, code_f, share_f, least in SOURCES:
        rows = get_json(url)
        if not rows or code_f not in rows[0] or share_f not in rows[0]:
            raise RuntimeError(f"{name}公司基本資料欄位改了：{list(rows[0]) if rows else '沒有資料'}")
        got = {}
        for r in rows:
            n = str(r[share_f]).replace(",", "").strip()
            if n.isdigit() and int(n) > 0:
                got[r[code_f].strip()] = int(n)
        print(f"{name}已發行股數：{len(got)} 家")
        if len(got) < least:
            raise RuntimeError(f"{name}已發行股數筆數異常：{len(got)}")
        out.update(got)
    return out


def load(path: Path, default):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def main() -> int:
    old = load(OUT, {})
    now = datetime.now(TW)
    error = None
    try:
        shares, shares_date = fetch_shares(), now.strftime("%Y/%m/%d")
    except Exception as ex:
        error = ex
        shares, shares_date = old.get("shares", {}), old.get("shares_date", "")
        print(f"已發行股數更新失敗（{ex}），沿用 {shares_date or '（沒有舊資料）'} 的股數")

    months, hist, lack = {}, {}, []
    for path in sorted(FILING_DIR.glob("*.json")):
        for r in load(path, []):
            co, mk = r["co_id"], f"{r['data_year']}{r['data_month']:02d}"
            if co not in hist:
                hist[co] = load(HIST_DIR / f"{co}.json", {}).get("prices", {})
            avg = (hist[co].get(f"{r['data_year'] + 1911}{r['data_month']:02d}") or {}).get("a")
            prev = old.get("months", {}).get(mk, {}).get(co, [None, None])
            row = [avg or prev[0], prev[1] or shares.get(co)]
            months.setdefault(mk, {})[co] = row
            if None in row:
                lack.append(f"{mk} {co}（{'、'.join(n for n, v in zip(('均價', '股數'), row) if v is None)}）")
    print(f"{len(months)} 個資料月份、{sum(map(len, months.values()))} 筆；缺資料 {len(lack)} 筆 {lack[:20]}")

    new = {"shares_date": shares_date, "shares": dict(sorted(shares.items())),
           "months": {k: dict(sorted(v.items())) for k, v in sorted(months.items())}}
    # 內容（不看日期）沒變就不重寫，避免每次執行都多一個 commit
    if any(new[k] != old.get(k) for k in ("shares", "months")):
        OUT.write_text(json.dumps({"updated": now.strftime("%Y/%m/%d %H:%M"), **new},
                                  ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print("已更新 data/market.json")
    return 1 if error else 0


if __name__ == "__main__":
    sys.exit(main())

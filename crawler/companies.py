"""
產生 data/companies.json：上市/上櫃公司代號、簡稱、產業別（給網站的股票代號提示清單使用）
資料來源：證交所「本國上市/上櫃證券國際證券辨識號碼一覽表」，只取股票（CFI 代碼 ES 開頭）

用法：python crawler/companies.py
"""
import html
import json
import re
import urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "data" / "companies.json"
SOURCES = [(2, "上市"), (4, "上櫃")]


def fetch_companies() -> list[list[str]]:
    out = []
    for mode, market in SOURCES:
        url = f"https://isin.twse.com.tw/isin/C_public.jsp?strMode={mode}"
        raw = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}),
                                     timeout=120).read().decode("cp950", "replace")
        for tr in re.findall(r"<tr>(.*?)</tr>", raw, re.S):
            tds = [html.unescape(re.sub(r"<[^>]+>", "", t)).strip()
                   for t in re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)]
            if len(tds) >= 7 and tds[5].startswith("ES"):
                code, _, name = tds[0].partition("　")
                out.append([code.strip(), name.strip(), market, tds[4]])
    return out


def update_companies() -> int:
    data = fetch_companies()
    if len(data) < 1000:          # 資料異常就不覆蓋舊檔
        raise RuntimeError(f"公司清單筆數異常：{len(data)}")
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return len(data)


if __name__ == "__main__":
    print(f"已更新公司清單：{update_companies()} 家")

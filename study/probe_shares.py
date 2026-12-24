"""一次性試抓：過去各月的已發行股數能不能取得（外資持股統計裡有「發行股數」）。只印結果，不存檔。"""
import json, time, urllib.request
def get(u):
    try:
        r = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
        return json.loads(urllib.request.urlopen(r, timeout=60).read().decode("utf-8-sig"))
    except Exception as ex:
        return {"error": repr(ex)}
for d in ("20220630", "20240628", "20261130"):
    j = get(f"https://www.twse.com.tw/rwd/zh/fund/MI_QFIIS?date={d}&selectType=ALLBUT0999&response=json")
    print("TWSE", d, j.get("stat") or j.get("error"), j.get("date"), j.get("fields"), len(j.get("data") or []))
    print([r for r in j.get("data") or [] if r[0].strip() in ("2330", "3231", "3037")])
    s = f"{d[:4]}/{d[4:6]}/{d[6:]}"
    j = get(f"https://www.tpex.org.tw/www/zh-tw/insti/qfii?date={s}&response=json")
    t = (j.get("tables") or [{}])[0]
    print("TPEx", d, j.get("stat") or j.get("error"), j.get("date"), t.get("fields"), len(t.get("data") or []))
    print([r for r in t.get("data") or [] if any(str(x).strip() in ("6547", "3691", "3363") for x in r[:3])])
    time.sleep(4)

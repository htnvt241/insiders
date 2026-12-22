"""
內部人持股異動明細頁（ajax_query6_1）整理程式

功能：
  1. 解析觀測站明細頁的每一列內部人資料（只取普通股）
  2. 合併同一人的多重身分（去重複）
  3. 計算公司層級淨額（type 1 / 3 / 5，本月增加 - 本月減少，所有內部人）
  4. 判斷條件01~04（任一個人達標就算）
  5. 產生「重點摘要」（董/總/會/財/大）
  6. 產生「網頁整理資料」要顯示的列（本月增加或減少任一項不為 0）
  7. 產生 rest：本月沒異動的人（給多空信號的家族質押比例用）
  8. rows：申報表每一列原始資料（所有人、所有股票種類），爬蟲存到 data/filings 供日後新功能使用

type 編號（「本月增加」「本月減少」欄由上到下）：
  1 自有股數(集中/櫃檯)  2 自有股數(其它原因-不含私募)  3 私募股數
  4 保留運用決定權信託股數  5 設定質權股數（減少欄為解除質權股數）
"""

import re
import time
import html as htmllib
import http.cookiejar
import urllib.request

DETAIL_URL = (
    "https://mopsov.twse.com.tw/mops/web/ajax_query6_1?encodeURIComponent=1&step=1"
    "&firstin=1&off=1&keyword4=&code1=&TYPEK2=&checkbtn=&queryName=co_id&inpuType=co_id"
    "&TYPEK=all&isnew=false&co_id={co_id}&year={year}&month={month:02d}"
)

# 整理規則版本：必須和 assets/parser.js 的 RULE_VER 相同；規則改了兩邊都要加 1
RULE_VER = 2

WATCH_TYPES = (1, 3, 5)          # 只關注的 type
SUMMARY_TYPES = (1, 3)           # 重點摘要只列買進；5 設定質權不列（2026/12/22 用 5 年資料驗證，看不出是利多）
THRESHOLD = 3000                 # 條件01~03 門檻
THRESHOLD_C04 = 1000             # 條件04 門檻
SPOUSE = "之配偶及未成年子女"
LEGAL_REP = "之法人代表人"
NOMINEE = "利用他人名義持有者"

# 重點摘要：身分 → 簡稱（順序即顯示順序）
KEY_TITLES = [("董事長", "董"), ("總經理", "總"), ("會計部門主管", "會"),
              ("財務部門主管", "財"), ("大股東", "大")]


def detail_url(co_id: str, year: int, month: int) -> str:
    return DETAIL_URL.format(co_id=co_id, year=year, month=month)


# 觀測站偶爾回 307 轉址（要求帶 session cookie）或 502，所以用會保存 cookie 的連線並自動重試
_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def fetch_detail_html(co_id: str, year: int, month: int, retries: int = 3) -> str:
    url = detail_url(co_id, year, month)
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            page = _opener.open(req, timeout=60).read().decode("utf-8", "replace")
            if "查詢過於頻繁" in page:
                raise RuntimeError("查詢過於頻繁")
            return page
        except Exception as e:
            last_err = e
            if attempt < retries:
                time.sleep([5, 20, 60][min(attempt, 2)])
    raise last_err


# ── 解析 ───────────────────────────────────────────────────────────────
def _cell_text(raw: str) -> str:
    # 觀測站同一個名稱有時多一個空白（例如 "INT'L  Co." 與 "INT'L Co."），統一成單一空白才能正確去重複
    return re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", "", raw))).strip()


def _cell_numbers(raw: str) -> list[int]:
    parts = re.split(r"<br\s*/?>", raw)
    nums = []
    for p in parts:
        t = _cell_text(p).replace(",", "")
        if re.fullmatch(r"-?\d+", t):
            nums.append(int(t))
    return (nums + [0] * 5)[:5]


def _cell_remark(raw: str) -> str:
    t = _cell_text(re.sub(r"<br\s*/?>", "\n", raw))
    m = re.search(r"身份別備註：\s*(.*)", t, re.S)
    return m.group(1).strip() if m else ""


def parse_all_rows(page_html: str) -> list[dict]:
    """解析明細頁，回傳每一列原始資料（所有股票種類，原樣保存用）。"""
    rows = []
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", page_html, re.S):
        tds = re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)
        if len(tds) < 7:
            continue
        rows.append({
            "role":     _cell_text(tds[0]),
            "name":     _cell_text(tds[1]),
            "kind":     _cell_text(tds[2]),
            "before":   _cell_numbers(tds[3]),
            "inc":      _cell_numbers(tds[4]),
            "dec":      _cell_numbers(tds[5]),
            "after":    _cell_numbers(tds[6]),
            "remark":   _cell_remark(tds[6]),
        })
        if len(tds) > 7:                       # 觀測站之後若多出欄位，也原樣留下文字
            rows[-1]["extra"] = [_cell_text(re.sub(r"<br\s*/?>", "\n", t)) for t in tds[7:]]
    return rows


def parse_rows(page_html: str) -> list[dict]:
    """解析明細頁，回傳每一列（只取普通股）。"""
    return [r for r in parse_all_rows(page_html) if r["kind"] == "普通股"]


# ── 身分處理 ───────────────────────────────────────────────────────────
def _strip_self(role: str) -> str:
    return role[:-2] if role.endswith("本人") else role


def _base_title(role: str) -> str:
    """'董事長之法人代表人之配偶及未成年子女' → '董事長'；'副總經理本人' → '副總經理'
    '董事長利用他人名義持有者' → '董事長'"""
    head = role.split("之")[0]
    if head.endswith(NOMINEE):
        head = head[: -len(NOMINEE)]
    return _strip_self(head)


def _display_role(row: dict, self_names: dict) -> str:
    """
    把非本人的身分加上本人名稱，例如：
      董事長之法人代表人 → 董事長(珵合投資股份有限公司)之法人代表人
      副總經理本人之配偶及未成年子女 → 副總經理(顏暐駩)之配偶及未成年子女
    self_names: {身分: 最近一筆本人姓名}，由上往下掃描時更新
    """
    role = row["role"]
    if role.endswith(SPOUSE):
        owner_role = role[: -len(SPOUSE)]
        owner = self_names.get(owner_role, "")
        if owner_role.endswith(LEGAL_REP):            # 法人代表人之配偶
            title = owner_role[: -len(LEGAL_REP)]
            corp = self_names.get(title + "本人", "")
            head = f"{title}({corp}){LEGAL_REP}" if corp else owner_role
        else:
            head = _strip_self(owner_role)
        return f"{head}({owner}){SPOUSE}" if owner else f"{head}{SPOUSE}"
    if role.endswith(LEGAL_REP):
        title = role[: -len(LEGAL_REP)]
        corp = self_names.get(title + "本人", "")
        return f"{title}({corp}){LEGAL_REP}" if corp else role
    if role.endswith(NOMINEE):                        # 董事長利用他人名義持有者
        title = role[: -len(NOMINEE)]
        owner = self_names.get(title + "本人", "")
        return f"{title}({owner}){NOMINEE}" if owner else role
    return _strip_self(role)


def merge_persons(rows: list[dict]) -> list[dict]:
    """
    合併同一人的多重身分。
      有姓名：姓名 + 增減股數都相同 → 同一人
      無姓名（配偶及未成年子女）：所屬本人相同 + 增減股數相同 → 同一人
    """
    self_names: dict[str, str] = {}
    persons: dict[tuple, dict] = {}
    order = []
    for r in rows:
        role = r["role"]
        if not role.endswith(SPOUSE) and r["name"]:
            self_names[role] = r["name"]
        display = _display_role(r, self_names)
        if r["name"]:
            key = ("N", r["name"], tuple(r["inc"]), tuple(r["dec"]))
        else:
            owner = self_names.get(role[: -len(SPOUSE)], "") if role.endswith(SPOUSE) else ""
            key = ("S", owner, tuple(r["inc"]), tuple(r["dec"]))
            if not owner:                      # 找不到本人，無法判斷，視為獨立
                key = key + (len(order),)
        if key not in persons:
            persons[key] = {**r, "roles": [], "raw_roles": [], "display_roles": []}
            order.append(key)
        p = persons[key]
        p["raw_roles"].append(role)
        if display not in p["display_roles"]:
            p["display_roles"].append(display)
    for k in order:
        p = persons[k]
        if k[0] == "S" and k[1] and all(r.endswith(SPOUSE) for r in p["raw_roles"]) \
                and not any(LEGAL_REP in r for r in p["raw_roles"]):
            # 配偶：董事(郭旭東)之配偶…/副總經理(郭旭東)之配偶… → 董事/副總經理(郭旭東)之配偶及未成年子女
            titles = []
            for r in p["raw_roles"]:
                t = _strip_self(r[: -len(SPOUSE)])
                if t not in titles:
                    titles.append(t)
            p["label"] = f"{'/'.join(titles)}({k[1]}){SPOUSE}"
        else:
            p["label"] = "/".join(p["display_roles"]) + (f": {p['name']}" if p["name"] else "")
    return [persons[k] for k in order]


# ── 計算 ───────────────────────────────────────────────────────────────
def company_net(persons: list[dict]) -> dict:
    """所有內部人（去重複後）type 1/3/5 淨額。"""
    return {t: sum(p["inc"][t - 1] - p["dec"][t - 1] for p in persons) for t in WATCH_TYPES}


def check_conditions(persons: list[dict]) -> list[str]:
    conds = set()
    for p in persons:
        if p["inc"][0] >= THRESHOLD: conds.add("條件01")
        if p["inc"][2] >= THRESHOLD: conds.add("條件02")
        if p["inc"][4] >= THRESHOLD: conds.add("條件03")
        is_cfo = any(_base_title(r) == "財務部門主管" for r in p["raw_roles"])
        if is_cfo and p["inc"][0] >= THRESHOLD_C04: conds.add("條件04")
    return sorted(conds)


def key_summary(persons: list[dict]) -> str:
    """重點摘要，只列買進（自有集中 1、私募 3），例如 '董/總(1,3)'；多位關鍵人物以「、」分隔。"""
    parts = []
    for p in persons:
        types = [t for t in SUMMARY_TYPES if p["inc"][t - 1] > 0]
        if not types:
            continue
        titles = {_base_title(r) for r in p["raw_roles"]}
        abbrs = [ab for full, ab in KEY_TITLES
                 if full in titles or (full == "大股東" and any("大股東" in t for t in titles))]
        if abbrs:
            parts.append(f"{'/'.join(abbrs)}({','.join(map(str, types))})")
    seen, out = set(), []
    for s in parts:
        if s not in seen:
            seen.add(s); out.append(s)
    return "、".join(out)


def tidy_rows(persons: list[dict]) -> list[dict]:
    """網頁整理資料：本月增加或本月減少（全部 5 項）任一項不為 0 的人都列出。
    同一人身兼數職已在 merge_persons 合併成一列（身分用「/」隔開）。"""
    return [p for p in persons if any(p["inc"]) or any(p["dec"])]


def rest_rows(persons: list[dict]) -> list[dict]:
    """本月沒有異動的人（格式同 tidy）。tidy + rest = 申報表上所有內部人（普通股，多重身分已合併）。
    多空信號「質押比例過高」做家族歸戶時，要把沒異動的家族成員的持股、質押也算進去。"""
    return [{"label": p["label"], "before": p["before"], "inc": p["inc"], "dec": p["dec"], "after": p["after"]}
            for p in persons if not (any(p["inc"]) or any(p["dec"]))]


def couple_duplicates(persons: list[dict]) -> set[int]:
    """夫妻兩人都是內部人時，同一批股票會申報兩次（本人一列、另一半的「配偶及未成年子女」又一列）。
    回傳重複、不該再加一次的列在 persons 裡的位置。
    ⚠️ 必須與 assets/signals.js 的 findCouples 相同邏輯（認夫妻的規則說明在那邊）；改其中一邊時另一邊也要改。"""
    own: dict[str, list[int]] = {}
    spouse: dict[str, list[int]] = {}
    for i, p in enumerate(persons):
        roles, sep, name = p["label"].partition(": ")
        if sep:
            own.setdefault(name, []).append(i)
        elif roles.endswith(SPOUSE):
            m = re.search(r"\(([^()]+)\)$", roles[: -len(SPOUSE)])
            if m:
                spouse.setdefault(m.group(1), []).append(i)

    def sig(i: int) -> tuple:                          # before[0] 是選任當時持股，配偶列不一定有
        p = persons[i]
        return (*p["before"][1:], *p["inc"], *p["dec"], *p["after"])

    count: dict[tuple, int] = {}
    owners: dict[tuple, list[str]] = {}
    for group in (own, spouse):
        for name, idx in group.items():
            for i in idx:
                count[sig(i)] = count.get(sig(i), 0) + 1
                if group is own and len(idx) == 1:
                    owners.setdefault(sig(i), []).append(name)

    def odd(s: tuple) -> bool:
        return any(n % 1000 for n in s)

    drop, done = set(), set()
    for a, a_spouse in spouse.items():
        if len(a_spouse) != 1 or len(own.get(a, [])) != 1 or not any(sig(a_spouse[0])):
            continue
        ia, isa = own[a][0], a_spouse[0]
        for b in owners.get(sig(isa), []):
            if a == b or (b, a) in done or len(spouse.get(b, [])) != 1:
                continue
            ib, isb = own[b][0], spouse[b][0]
            sa, sb = sig(ia), sig(ib)
            same = sig(isb) == sa
            mutual = any(sa) and same and (odd(sa) or odd(sb) or sa != sb)
            pa, pb, ps = persons[ia], persons[ib], persons[isb]
            hold = [n for n in (pb["before"][1], pb["after"][0]) if n]
            one_way = (bool(hold) and all(n % 1000 for n in hold) and count[sb] == 2
                       and all(ps["after"][k] >= pa["after"][k] for k in (0, 3)) and ps["before"][1] >= pa["before"][1])
            if mutual or one_way:
                done.add((a, b))
                drop.update((isa, isb if same else ia))
    return drop


def chart_rows(persons: list[dict]) -> list[dict]:
    """「股價 vs 內部人買賣圖」用：有異動的人，夫妻互相申報的同一批股票只留一列"""
    drop = couple_duplicates(persons)
    return tidy_rows([p for i, p in enumerate(persons) if i not in drop])


def analyze(page_html: str) -> dict:
    all_rows = parse_all_rows(page_html)
    persons = merge_persons([r for r in all_rows if r["kind"] == "普通股"])
    return {
        "rows": all_rows,
        "net": company_net(persons),
        "conditions": check_conditions(persons),
        "summary": key_summary(persons),
        "tidy": tidy_rows(persons),
        "rest": rest_rows(persons),
        "persons": persons,
    }

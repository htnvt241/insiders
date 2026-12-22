// 明細頁整理規則（JavaScript 版）
// ⚠️ 必須與 crawler/insider_parser.py 保持相同邏輯；修改其中一邊時另一邊也要改。
(function () {
  const WATCH_TYPES = [1, 3, 5];
  const SUMMARY_TYPES = [1, 3];            // 重點摘要只列買進，不列 5 設定質權（與 insider_parser.py 相同）
  const THRESHOLD = 3000, THRESHOLD_C04 = 1000;
  const SPOUSE = "之配偶及未成年子女", LEGAL_REP = "之法人代表人", NOMINEE = "利用他人名義持有者";
  const KEY_TITLES = [["董事長", "董"], ["總經理", "總"], ["會計部門主管", "會"], ["財務部門主管", "財"], ["大股東", "大"]];

  const decoder = document.createElement("textarea");
  function unescape(s) { decoder.innerHTML = s; return decoder.value; }
  const cellText = (raw) => unescape(raw.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
  function cellNumbers(raw) {
    const nums = [];
    for (const p of raw.split(/<br\s*\/?>/i)) {
      const t = cellText(p).replace(/,/g, "");
      if (/^-?\d+$/.test(t)) nums.push(parseInt(t, 10));
    }
    return nums.concat([0, 0, 0, 0, 0]).slice(0, 5);
  }
  const endsWith = (s, x) => s.endsWith(x);
  const cut = (s, x) => s.slice(0, s.length - x.length);
  const stripSelf = (role) => (role.endsWith("本人") ? role.slice(0, -2) : role);
  function baseTitle(role) {
    let head = role.split("之")[0];
    if (endsWith(head, NOMINEE)) head = cut(head, NOMINEE);
    return stripSelf(head);
  }

  function parseRows(html) {
    const rows = [];
    for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const tds = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
      if (tds.length < 7) continue;
      rows.push({
        role: cellText(tds[0]), name: cellText(tds[1]), kind: cellText(tds[2]),
        before: cellNumbers(tds[3]), inc: cellNumbers(tds[4]), dec: cellNumbers(tds[5]), after: cellNumbers(tds[6]),
      });
    }
    return rows.filter((r) => r.kind === "普通股");
  }

  function displayRole(row, selfNames) {
    const role = row.role;
    if (endsWith(role, SPOUSE)) {
      const ownerRole = cut(role, SPOUSE);
      const owner = selfNames[ownerRole] || "";
      let head;
      if (endsWith(ownerRole, LEGAL_REP)) {
        const title = cut(ownerRole, LEGAL_REP), corp = selfNames[title + "本人"] || "";
        head = corp ? `${title}(${corp})${LEGAL_REP}` : ownerRole;
      } else head = stripSelf(ownerRole);
      return owner ? `${head}(${owner})${SPOUSE}` : `${head}${SPOUSE}`;
    }
    if (endsWith(role, LEGAL_REP)) {
      const title = cut(role, LEGAL_REP), corp = selfNames[title + "本人"] || "";
      return corp ? `${title}(${corp})${LEGAL_REP}` : role;
    }
    if (endsWith(role, NOMINEE)) {
      const title = cut(role, NOMINEE), owner = selfNames[title + "本人"] || "";
      return owner ? `${title}(${owner})${NOMINEE}` : role;
    }
    return stripSelf(role);
  }

  function mergePersons(rows) {
    const selfNames = {}, persons = new Map();
    for (const r of rows) {
      const role = r.role;
      if (!endsWith(role, SPOUSE) && r.name) selfNames[role] = r.name;
      const display = displayRole(r, selfNames);
      let key, kind, owner = "";
      if (r.name) { kind = "N"; key = JSON.stringify(["N", r.name, r.inc, r.dec]); }
      else {
        kind = "S";
        owner = endsWith(role, SPOUSE) ? selfNames[cut(role, SPOUSE)] || "" : "";
        key = JSON.stringify(["S", owner, r.inc, r.dec, owner ? null : persons.size]);
      }
      if (!persons.has(key)) persons.set(key, { ...r, kind, owner, raw_roles: [], display_roles: [] });
      const p = persons.get(key);
      p.raw_roles.push(role);
      if (!p.display_roles.includes(display)) p.display_roles.push(display);
    }
    const out = [...persons.values()];
    for (const p of out) {
      if (p.kind === "S" && p.owner && p.raw_roles.every((r) => endsWith(r, SPOUSE)) && !p.raw_roles.some((r) => r.includes(LEGAL_REP))) {
        const titles = [];
        for (const r of p.raw_roles) { const t = stripSelf(cut(r, SPOUSE)); if (!titles.includes(t)) titles.push(t); }
        p.label = `${titles.join("/")}(${p.owner})${SPOUSE}`;
      } else {
        p.label = p.display_roles.join("/") + (p.name ? `: ${p.name}` : "");
      }
    }
    return out;
  }

  function analyze(html) {
    const persons = mergePersons(parseRows(html));
    const net = {};
    for (const t of WATCH_TYPES) net[String(t)] = persons.reduce((s, p) => s + p.inc[t - 1] - p.dec[t - 1], 0);
    const conds = new Set();
    for (const p of persons) {
      if (p.inc[0] >= THRESHOLD) conds.add("條件01");
      if (p.inc[2] >= THRESHOLD) conds.add("條件02");
      if (p.inc[4] >= THRESHOLD) conds.add("條件03");
      if (p.raw_roles.some((r) => baseTitle(r) === "財務部門主管") && p.inc[0] >= THRESHOLD_C04) conds.add("條件04");
    }
    const parts = [];
    for (const p of persons) {
      const types = SUMMARY_TYPES.filter((t) => p.inc[t - 1] > 0);
      if (!types.length) continue;
      const titles = new Set(p.raw_roles.map(baseTitle));
      const abbrs = KEY_TITLES.filter(([full]) => titles.has(full) || (full === "大股東" && [...titles].some((t) => t.includes("大股東")))).map(([, ab]) => ab);
      if (abbrs.length) parts.push(`${abbrs.join("/")}(${types.join(",")})`);
    }
    // 網頁整理資料：本月增加或本月減少（全部 5 項）任一項不為 0 的人都列出（與 insider_parser.py 相同）
    const tidy = persons.filter((p) => p.inc.some((v) => v !== 0) || p.dec.some((v) => v !== 0))
      .map((p) => ({ label: p.label, before: p.before, inc: p.inc, dec: p.dec, after: p.after }));
    // 本月沒異動的人（格式同 tidy；與 insider_parser.py 相同）
    const rest = persons.filter((p) => !(p.inc.some((v) => v !== 0) || p.dec.some((v) => v !== 0)))
      .map((p) => ({ label: p.label, before: p.before, inc: p.inc, dec: p.dec, after: p.after }));
    return { net, conditions: [...conds].sort(), summary: [...new Set(parts)].join("、"), tidy, rest };
  }

  // 以前存的重點摘要可能還有 5（設定質權），拿掉它：「董/總(1,5)、大(5)」→「董/總(1)」
  function buySummary(s) {
    const parts = (s || "").split("、").map((x) => x.replace(/\(([\d,]+)\)$/, (_, t) => {
      const keep = t.split(",").filter((n) => SUMMARY_TYPES.includes(+n));
      return keep.length ? `(${keep.join(",")})` : "()";
    })).filter((x) => x && !x.endsWith("()"));
    return [...new Set(parts)].join("、");
  }

  // 整理規則版本：insider_parser.py / parser.js 的規則改了就把數字加 1，已存的個股查詢結果會自動重抓
  const RULE_VER = 2;                      // 2：整理資料改成列出所有增減的人
  window.InsiderParser = { analyze, buySummary, RULE_VER };
})();

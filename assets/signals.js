// 多空信號：依每筆紀錄的「網頁整理資料」(tidy) 判斷，顯示在總表的「多空信號」欄
// 新增規則：在 RULES 加一筆 { id, name, side: "bull"(多) | "bear"(空), level: 1~3（3 最重）, color, check(record) }
// color 對應 style.css 的 .sig.c-<color>（例如 red = 暗紅底亮紅字）
// check 成立時回傳說明文字（滑鼠移上去看得到），不成立回傳 null
(function () {
  const SPOUSE = "之配偶及未成年子女";
  const NOMINEE = "利用他人名義持有者";
  const fmt = (n) => Number(n).toLocaleString("en-US");

  // 把每一列（已去除多重身分重複的人）歸成家族：本人＋配偶及未成年子女＋利用他人名義持有者
  // 家族用「本人姓名」辨識；同一個人頭替好幾個人持有時，那幾個家族合併成一個
  function families(tidy) {
    const parent = {};
    const find = (k) => (parent[k] === undefined ? (parent[k] = k) : parent[k] === k ? k : (parent[k] = find(parent[k])));
    const union = (a, b) => { parent[find(a)] = find(b); };
    const keys = tidy.map((p, i) => {
      const label = p.label || "";
      const cut = label.indexOf(": ");
      const roles = cut >= 0 ? label.slice(0, cut) : label;
      const name = cut >= 0 ? label.slice(cut + 2) : "";
      const owners = [];
      for (const m of roles.matchAll(/\(([^()]+)\)利用他人名義持有者/g)) owners.push(m[1]);
      const sp = roles.endsWith(SPOUSE) ? roles.slice(0, -SPOUSE.length).match(/\(([^()]+)\)$/) : null;
      if (sp) owners.push(sp[1]);
      // 有姓名就用姓名當家族；人頭再和它替誰持有的本人合併。配偶沒有姓名，直接歸到本人。認不出本人的自成一家
      const key = name ? "人:" + name : owners.length ? "人:" + owners[0] : "?:" + i;
      find(key);
      owners.forEach((o) => union("人:" + o, key));
      return key;
    });
    const net = {};
    tidy.forEach((p, i) => {
      const k = find(keys[i]);
      net[k] = (net[k] || 0) + ((p.inc && p.inc[0]) || 0) - ((p.dec && p.dec[0]) || 0);
    });
    return net;                                   // { 家族: 自有股數(集中) 淨增減 }
  }

  const RULES = [
    {
      id: "cluster_sell", name: "群聚賣出", side: "bear", level: 3, color: "red",
      // 賣出家族 ≥ 3 個，且全公司（所有家族加總）自有股數(集中) 淨賣出
      check(r) {
        const fam = Object.values(families(r.tidy || []));
        const sellers = fam.filter((v) => v < 0).length;
        const total = fam.reduce((a, b) => a + b, 0);
        if (sellers >= 3 && total < 0) return `${sellers} 個家族淨賣出，全公司淨賣 ${fmt(-total)} 股`;
        return null;
      },
    },
  ];

  function evaluate(r) {
    if (!r._signals) {
      r._signals = [];
      for (const rule of RULES) {
        const why = rule.check(r);
        if (why) r._signals.push({ id: rule.id, name: rule.name, side: rule.side, level: rule.level, color: rule.color, why });
      }
      // 排序用分數：多方加嚴重度、空方減嚴重度
      r._signalScore = r._signals.reduce((s, x) => s + (x.side === "bull" ? x.level : -x.level), 0);
    }
    return r._signals;
  }

  window.Signals = { evaluate, families, RULES };
})();

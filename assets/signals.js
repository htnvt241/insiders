// 多空信號：依每筆紀錄的「網頁整理資料」(tidy) 判斷，顯示在總表的「多空信號」欄
// 新增規則：在 RULES 加一筆 { id, name, side: "bull"(多) | "bear"(空), strength: "strong"(強) | "weak"(弱), check(record) }
// 顏色由多空＋強弱自動決定（多 = 紅色系、空 = 綠色系），對應 style.css 的 .sig.<side>-<strength>
// check 成立時回傳說明文字（滑鼠移上去看得到），不成立回傳 null
(function () {
  const SPOUSE = "之配偶及未成年子女";
  const NOMINEE = "利用他人名義持有者";
  const fmt = (n) => Number(n).toLocaleString("en-US");

  // 把每個人（已去除多重身分重複的人）歸成家族：本人＋配偶及未成年子女＋利用他人名義持有者
  // 家族用「本人姓名」辨識；同一個人頭替好幾個人持有時，那幾個家族合併成一個
  // 傳入身分姓名 label 的陣列，回傳每個人所屬家族的代號（同家族代號相同，"人:姓名" 或認不出本人的 "?:序號"）
  function familyKeys(labels) {
    const parent = {};
    const find = (k) => (parent[k] === undefined ? (parent[k] = k) : parent[k] === k ? k : (parent[k] = find(parent[k])));
    const union = (a, b) => { parent[find(a)] = find(b); };
    const keys = labels.map((label, i) => {
      label = label || "";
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
    return keys.map(find);
  }

  // { 家族: 自有股數(集中) 淨增減 }（只看本月有異動的人）
  function families(tidy) {
    const keys = familyKeys(tidy.map((p) => p.label));
    const net = {};
    tidy.forEach((p, i) => {
      net[keys[i]] = (net[keys[i]] || 0) + ((p.inc && p.inc[0]) || 0) - ((p.dec && p.dec[0]) || 0);
    });
    return net;
  }

  // 各家族的持股與質押：本月有異動的人（tidy）＋沒異動但有持股/質押的人（rest）一起歸戶
  // 回傳 [{ name, hold: 本月實際自有持有股數, pledged: 截至本月底累計設質, newPledge: 本月設定質權股數, released: 本月解除質權股數 }]
  function pledgeFamilies(r) {
    const tidy = r.tidy || [], rest = r.rest || [];
    const keys = familyKeys(tidy.map((p) => p.label).concat(rest.map((x) => (Array.isArray(x) ? x[0] : x.label))));
    const fam = {};
    const get = (k) => (fam[k] = fam[k] || { name: k.startsWith("人:") ? k.slice(2) : "", hold: 0, pledged: 0, newPledge: 0, released: 0 });
    tidy.forEach((p, i) => {
      const f = get(keys[i]);
      f.hold += (p.after && p.after[0]) || 0;
      f.pledged += (p.after && p.after[3]) || 0;
      f.newPledge += (p.inc && p.inc[4]) || 0;
      f.released += (p.dec && p.dec[4]) || 0;
    });
    rest.forEach((x, j) => {
      const f = get(keys[tidy.length + j]);
      if (Array.isArray(x)) { f.hold += x[1] || 0; f.pledged += x[2] || 0; return; }   // 早期格式 [身分姓名, 持有, 質押]
      f.hold += (x.after && x.after[0]) || 0;
      f.pledged += (x.after && x.after[3]) || 0;
    });
    return Object.values(fam);
  }

  const lots = (n) => (n >= 10000 ? fmt(Math.round(n / 1000)) : String(Math.round(n / 100) / 10));   // 股 → 張

  const WEIGHT = { strong: 2, weak: 1 };   // 排序用的力道分數：強 2、弱 1

  const RULES = [
    {
      id: "cluster_sell", name: "群聚賣出", side: "bear", strength: "strong",
      // 賣出家族 ≥ 3 個，且全公司（所有家族加總）自有股數(集中) 淨賣出
      check(r) {
        const fam = Object.values(families(r.tidy || []));
        const sellers = fam.filter((v) => v < 0).length;
        const total = fam.reduce((a, b) => a + b, 0);
        if (sellers >= 3 && total < 0) return `${sellers} 個家族淨賣出，全公司淨賣 ${fmt(-total)} 股`;
        return null;
      },
    },
    {
      id: "pledge_high", name: "質押比例過高", side: "bear", strength: "strong",
      // 任一家族：累計質押 ÷ 目前持有 > 70%，而且本月有新設定質權（只是存量高、本月沒新押的不算）
      check(r) {
        const hits = pledgeFamilies(r)
          .filter((f) => f.newPledge > 0 && f.hold > 0 && f.pledged / f.hold > 0.7)
          .sort((a, b) => b.pledged / b.hold - a.pledged / a.hold);
        if (!hits.length) return null;
        return hits.map((f) => `${f.name || "（未具名）"}家族質押 ${Math.round((f.pledged / f.hold) * 1000) / 10}%`
          + `（${lots(f.pledged)} 張／持有 ${lots(f.hold)} 張），本月新質押 ${lots(f.newPledge)} 張`).join("；")
          + (r.rest ? "" : "（舊資料：未含本月沒異動的家族成員）");
      },
    },
  ];

  function evaluate(r) {
    if (!r._signals) {
      r._signals = [];
      for (const rule of RULES) {
        const why = rule.check(r);
        if (why) r._signals.push({ id: rule.id, name: rule.name, side: rule.side, strength: rule.strength, why });
      }
      // 排序用分數：多方加力道、空方減力道
      r._signalScore = r._signals.reduce((s, x) => s + (x.side === "bull" ? 1 : -1) * WEIGHT[x.strength], 0);
    }
    return r._signals;
  }

  window.Signals = { evaluate, families, familyKeys, pledgeFamilies, RULES };
})();

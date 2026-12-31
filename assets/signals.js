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
  // couples：[[甲, 乙], ...]，兩人都是內部人的夫妻（見 findCouples），兩家併成一家
  function familyKeys(labels, couples = []) {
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
    couples.forEach(([a, b]) => union("人:" + a, "人:" + b));
    return keys.map(find);
  }

  // 夫妻兩人都是內部人時，同一批股票會申報兩次：本人一列、另一半的「配偶及未成年子女」又一列。
  // 申報表沒寫配偶姓名，只能用數字認：甲的配偶列和乙本人的上月持股、增減、本月持股、質押完全相同，而且符合下列任一種
  //   1. 乙的配偶列也和甲本人完全相同（兩邊剛好都是同樣的整張數不算，可能是巧合）
  //   2. 持股不是整張（上月、本月都有零股），整份申報表只有這兩列是這個數字，而且乙的配偶列不少於甲本人的持股
  //      （配偶列含未成年子女，可以比甲本人多；比甲少就不是夫妻）
  // 回傳 { couples: [[甲, 乙]], drop: 重複、不該再加一次的列 (Set) }
  // ⚠️ 必須與 crawler/insider_parser.py 的 couple_duplicates 相同邏輯（圖表的預先計算用）；改其中一邊時另一邊也要改
  function findCouples(people) {
    const self = {}, spouse = {};
    for (const p of people) {
      const label = p.label || "", cut = label.indexOf(": ");
      const m = cut < 0 && label.endsWith(SPOUSE) ? label.slice(0, -SPOUSE.length).match(/\(([^()]+)\)$/) : null;
      const to = cut >= 0 ? self : m ? spouse : null, name = cut >= 0 ? label.slice(cut + 2) : m && m[1];
      if (to && p.before && p.after) (to[name] = to[name] || []).push(p);
    }
    const nums = (p) => [...p.before.slice(1), ...p.inc, ...p.dec, ...p.after];   // before[0] 是選任當時持股，配偶列不一定有
    const sig = (p) => nums(p).join(",");
    const some = (p) => nums(p).some((n) => n);
    const odd = (p) => nums(p).some((n) => n % 1000);
    const oddHold = (p) => { const h = [p.before[1], p.after[0]].filter((n) => n); return h.length > 0 && h.every((n) => n % 1000); };   // 上月、本月都要有零股：整張配股後變零股的不算
    // 數字 → 出現幾列；數字 → 有哪些本人（只有一列的）
    const count = {}, owners = {};
    for (const group of [self, spouse]) for (const [name, rows] of Object.entries(group)) for (const p of rows) {
      const k = sig(p);
      count[k] = (count[k] || 0) + 1;
      if (group === self && rows.length === 1) (owners[k] = owners[k] || []).push(name);
    }

    const couples = [], drop = new Set(), done = new Set();
    for (const a of Object.keys(spouse)) {
      // 同一人有好幾列（各身分的增減不同）時不判斷，避免認錯
      const one = (rows) => rows && rows.length === 1;
      const sa = spouse[a][0];
      if (!one(spouse[a]) || !one(self[a]) || !some(sa)) continue;
      const A = self[a][0];
      for (const b of owners[sig(sa)] || []) {
        if (a === b || done.has(b + "/" + a) || !one(spouse[b])) continue;
        const B = self[b][0], sb = spouse[b][0];
        const mutual = some(A) && sig(sb) === sig(A) && (odd(A) || odd(B) || sig(A) !== sig(B));
        const oneWay = oddHold(B) && count[sig(B)] === 2 && [0, 3].every((i) => sb.after[i] >= A.after[i]) && sb.before[1] >= A.before[1];
        if (!mutual && !oneWay) continue;
        done.add(a + "/" + b);
        couples.push([a, b]);
        drop.add(sa);                                      // 甲的配偶列 = 乙本人
        drop.add(sig(sb) === sig(A) ? sb : A);             // 乙的配偶列 = 甲本人；含未成年子女而比較多時，留配偶列、去掉甲本人
      }
    }
    return { couples, drop };
  }

  // 申報表上的每個人（tidy ＋ rest）配上所屬家族，夫妻重複申報的列已去掉：[{ p, key }]
  const memberCache = new WeakMap();                       // 幾個規則都要用，同一筆紀錄只算一次
  function members(r) {
    if (memberCache.has(r)) return memberCache.get(r);
    const people = (r.tidy || []).concat((r.rest || []).map((x) => (Array.isArray(x)
      ? { label: x[0], before: [0, x[1] || 0, 0, x[2] || 0, 0], inc: [0, 0, 0, 0, 0], dec: [0, 0, 0, 0, 0], after: [x[1] || 0, 0, 0, x[2] || 0, 0] }
      : x)));                                              // 早期格式 [身分姓名, 持有, 質押]；本月沒異動，上月視為相同
    const { couples, drop } = findCouples(people);
    const keys = familyKeys(people.map((p) => p.label), couples);
    const list = people.map((p, i) => ({ p, key: keys[i] })).filter((x) => !drop.has(x.p));
    memberCache.set(r, list);
    return list;
  }

  // 本月有異動的人，夫妻互相申報的同一批股票只留一列（「股價 vs 內部人買賣圖」用）
  // 預先計算的圖表資料（data/history）沒有持股欄，爬蟲已先去掉重複，這裡會原樣回傳
  function uniqueTidy(r) {
    const { drop } = findCouples((r.tidy || []).concat((r.rest || []).filter((x) => !Array.isArray(x))));
    return (r.tidy || []).filter((p) => !drop.has(p));
  }

  // 全公司淨增減（增加 − 減少），總表的三個股數欄用：{ "1": 自有股數(集中), "3": 私募股數, "5": 設定質權股數 }
  // 紀錄裡存的 net 只去除同一人的多重身分，夫妻互相申報的同一批股票仍加了兩次，所以畫面一律用這裡算的
  function companyNet(r) {
    const net = { 1: 0, 3: 0, 5: 0 };
    for (const { p } of members(r)) for (const t of [1, 3, 5]) net[t] += ((p.inc && p.inc[t - 1]) || 0) - ((p.dec && p.dec[t - 1]) || 0);
    return net;
  }

  // { 家族: 自有股數(集中) 淨增減 }
  function families(r) {
    const net = {};
    for (const { p, key } of members(r)) net[key] = (net[key] || 0) + ((p.inc && p.inc[0]) || 0) - ((p.dec && p.dec[0]) || 0);
    return net;
  }

  // 各家族的持股與質押：本月有異動的人（tidy）＋沒異動但有持股/質押的人（rest）一起歸戶
  // 回傳 [{ name, hold: 本月實際自有持有股數, pledged: 截至本月底累計設質, newPledge: 本月設定質權股數, released: 本月解除質權股數,
  //         prevHold: 上月實際持有股數, prevPledged: 截至上月底累計設質 }]（上月數字就在同一份申報表的 before 欄，不用另外找上月的申報表）
  function pledgeFamilies(r) {
    const fam = {};
    for (const { p, key: k } of members(r)) {
      const f = fam[k] = fam[k] || { name: k.startsWith("人:") ? k.slice(2) : "", hold: 0, pledged: 0, newPledge: 0, released: 0, prevHold: 0, prevPledged: 0 };
      f.hold += (p.after && p.after[0]) || 0;
      f.pledged += (p.after && p.after[3]) || 0;
      f.prevHold += (p.before && p.before[1]) || 0;
      f.prevPledged += (p.before && p.before[3]) || 0;
      f.newPledge += (p.inc && p.inc[4]) || 0;
      f.released += (p.dec && p.dec[4]) || 0;
    }
    return Object.values(fam);
  }

  // 多方信號的門檻。加碼達一成：淨買進 ≥ 買進前持股的 10%，而且至少 10 張；三個多方信號都要求全公司合計淨買 ≥ 1 張
  // 逆勢買：當月股價跌幅達 18%。門檻用 5 年資料驗證過（2026/12/22），要改的話要重新驗證
  const ADD_RATIO = 0.1, ADD_SHARES = 10000, NET_BUY_SHARES = 1000, DROP = -0.18;
  // 符合的家族 [{ name, bought: 自有股數(集中) 淨買, prev: 上月持股 }]，買進比例高的在前；上月沒有持股的算不出比例，不列
  function bigAdders(r) {
    if (Object.values(families(r)).reduce((a, b) => a + b, 0) < NET_BUY_SHARES) return [];
    const fam = {};
    for (const { p, key } of members(r)) {
      const f = fam[key] = fam[key] || { name: key.startsWith("人:") ? key.slice(2) : "", bought: 0, prev: 0 };
      f.bought += ((p.inc && p.inc[0]) || 0) - ((p.dec && p.dec[0]) || 0);
      f.prev += (p.before && p.before[1]) || 0;
    }
    return Object.values(fam)
      .filter((f) => f.bought >= ADD_SHARES && f.prev > 0 && f.bought / f.prev >= ADD_RATIO)
      .sort((a, b) => b.bought / b.prev - a.bought / a.prev);
  }

  const lots = (n) => (n >= 10000 ? fmt(Math.round(n / 1000)) : String(Math.round(n / 100) / 10));   // 股 → 張

  // 申報表沒有的資料：當月均價、已發行股數（data/market.json，由 crawler/market.py 產生）
  // 個股查詢可以查任何月份，均價另外用 addPrices 補上（data/history/代號.json 的 prices）
  let market = {};
  const extraAvg = {};                                     // { "2330-11511": 當月均價 }
  let cache = new WeakMap();                               // 紀錄 → { list, score }；資料補進來時整個重算
  function setMarket(m) { market = m || {}; cache = new WeakMap(); }
  function addPrices(code, prices) {
    for (const [k, v] of Object.entries(prices || {})) if (v && v.a) extraAvg[`${code}-${+k.slice(0, 4) - 1911}${k.slice(4)}`] = v.a;
    cache = new WeakMap();
  }
  // 某家公司過去各月的已發行股數，以及名單外公司的營收與跌幅（data/chart_signals、data/stock 的代號.json）
  const extraShares = {}, extraBull = {};                  // { "3008": [["11012", 股數], ...] }、{ "3008": { "11511": [...] } }
  function addStock(code, j) {
    if (j.shares && j.shares.length) extraShares[code] = j.shares;
    if (j.bull) extraBull[code] = j.bull;
    cache = new WeakMap();
  }
  // 那個月有效的股數：只記有變動的月份，所以取不晚於 mk 的最後一筆
  function sharesAt(code, mk) {
    let n = null;
    for (const [k, v] of extraShares[code] || []) { if (k > mk) break; n = v; }
    return n;
  }
  // 多方信號要的月營收年增率、營收新高、股價跌幅（data/bull.json，由 crawler/bull.py 產生，只有全公司淨買 ≥ 1 張的公司）
  let bull = {};
  function setBull(b) { bull = b || {}; cache = new WeakMap(); }
  // 回傳 null（不是淨買，不用看）或 { bought: 全公司淨買, short, long, high, drop, prev: 上個月的 short }；還沒公布或缺資料的項目是 null 或 undefined
  function bullOf(r) {
    const bought = Object.values(families(r)).reduce((a, b) => a + b, 0);
    if (bought < NET_BUY_SHARES) return null;
    const mk = `${r.data_year}${String(r.data_month).padStart(2, "0")}`;
    const [short, long, high, drop, prev] = ((bull.months || {})[mk] || {})[r.co_id] || (extraBull[r.co_id] || {})[mk] || [];
    return { bought, short, long, high, drop, prev };
  }
  const known = (v) => v !== null && v !== undefined;
  // 營收回溫：近 3 個月營收年增率 > 近 12 個月營收年增率
  const speedUp = (b) => known(b.short) && known(b.long) && b.short > b.long;
  // 淨買，但營收還沒公布或缺股價，手上的資料又不足以判定兩個多方信號
  function bullUndecided(r) {
    const b = bullOf(r);
    if (!b) return false;
    if (known(b.short) && known(b.long) && !speedUp(b)) return false;                       // 營收沒回溫，兩個都不會成立
    const noDrop = known(b.drop) && b.drop > DROP, noHigh = known(b.high) && !b.high;
    if (noDrop && noHigh) return false;
    return !(known(b.short) && known(b.long) && known(b.high) && known(b.drop));
  }
  const growth = (v) => `${v > 0 ? "+" : ""}${Math.round(v * 1000) / 10}%`;
  const speedText = (b) => `近 3 個月營收年增率 ${growth(b.short)}，高於近 12 個月的 ${growth(b.long)}`;
  // 只是說明，不影響信號成不成立；四捨五入到 0.1% 後相同的不算下降
  const fallText = (b) => (known(b.prev) && Math.round(b.short * 1000) < Math.round(b.prev * 1000)
    ? `；短期比上個月下降（近 3 個月年增率 ${growth(b.prev)} → ${growth(b.short)}）` : "");

  function marketOf(r) {
    const mk = `${r.data_year}${String(r.data_month).padStart(2, "0")}`;
    const row = ((market.months || {})[mk] || {})[r.co_id] || [];
    return {
      avg: row[0] || extraAvg[`${r.co_id}-${mk}`] || null,
      shares: row[1] || sharesAt(r.co_id, mk) || (market.shares || {})[r.co_id] || null,
    };
  }

  // 大額淨賣出的兩個門檻：估算金額 ≥ 3,000 萬元，或股數 > 已發行股數的 0.03%
  const BIG_AMOUNT = 30000000, BIG_RATIO = 0.0003;
  // 回傳 null（不是淨賣出）或 { sold, avg, shares, amount, ratio, byAmount, byRatio }；缺均價或股數時對應的值是 null
  function netSell(r) {
    const total = Object.values(families(r)).reduce((a, b) => a + b, 0);
    if (total >= 0) return null;
    const sold = -total, { avg, shares } = marketOf(r);
    const amount = avg ? sold * avg : null, ratio = shares ? sold / shares : null;
    return { sold, avg, shares, amount, ratio, byAmount: amount !== null && amount >= BIG_AMOUNT, byRatio: ratio !== null && ratio > BIG_RATIO };
  }
  // 淨賣出，但缺均價或已發行股數，手上的資料又不足以判定有沒有達到門檻
  function undecided(r) {
    const s = netSell(r);
    return !!s && !s.byAmount && !s.byRatio && (s.amount === null || s.ratio === null);
  }

  const WEIGHT = { strong: 2, weak: 1 };   // 排序用的力道分數：強 2、弱 1

  const RULES = [
    {
      id: "cluster_sell", name: "群聚賣出", side: "bear", strength: "strong",
      // 賣出家族 ≥ 3 個，且全公司（所有家族加總）自有股數(集中) 淨賣出
      check(r) {
        const fam = Object.values(families(r));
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
    {
      id: "pledge_jump", name: "質押比例快速上升", side: "bear", strength: "weak",
      // 任一家族：質押比例一個月內上升超過 10 個百分點，而且累計質押股數有增加（只因持股減少而上升的不算）
      // 不管最後比例多高，可以和「質押比例過高」同時成立；上月沒有持股的，上月比例算 0%
      check(r) {
        const pct = (x) => Math.round(x * 1000) / 10;
        const hits = pledgeFamilies(r)
          .filter((f) => f.newPledge > 0 && f.pledged > f.prevPledged && f.hold > 0)
          .map((f) => ({ ...f, now: f.pledged / f.hold, prev: f.prevHold > 0 ? f.prevPledged / f.prevHold : 0 }))
          .filter((f) => f.now - f.prev > 0.1 + 1e-9)      // 1e-9：避免小數誤差讓剛好 10 個百分點的也成立
          .sort((a, b) => (b.now - b.prev) - (a.now - a.prev));
        if (!hits.length) return null;
        return hits.map((f) => `${f.name || "（未具名）"}家族質押比例 ${pct(f.prev)}% → ${pct(f.now)}%`
          + `，上升 ${pct(f.now - f.prev)} 個百分點（累計質押 ${lots(f.prevPledged)} → ${lots(f.pledged)} 張／持有 ${lots(f.hold)} 張）`).join("；")
          + (r.rest ? "" : "（舊資料：未含本月沒異動的家族成員）");
      },
    },
    {
      id: "big_net_sell", name: "大額淨賣出", side: "bear", strength: "weak",
      // 全公司自有股數(集中) 淨賣出，而且估算金額或占股本比例達到任一門檻；不看人數，可以和「群聚賣出」同時成立
      check(r) {
        const s = netSell(r);
        if (!s || !(s.byAmount || s.byRatio)) return null;
        const wan = s.amount === null ? "缺當月均價，無法估算金額"
          : `估算 ${s.amount >= 1e6 ? fmt(Math.round(s.amount / 1e4)) : (s.amount / 1e4).toFixed(1)} 萬元（均價 ${fmt(s.avg)}）${s.byAmount ? "，≥ 3,000 萬" : ""}`;
        const pct = s.ratio === null ? "缺已發行股數，無法算比例"
          : `占已發行股數 ${(s.ratio * 100).toFixed(s.ratio < 0.001 ? 4 : 2)}%${s.byRatio ? "，> 0.03%" : ""}`;
        return `全公司淨賣 ${lots(s.sold)} 張，${wan}，${pct}`;
      },
    },
    {
      id: "dip_buy", name: "逆勢買＋營收回溫", side: "bull", strength: "strong",
      // 全公司淨買 ≥ 1 張；當月股價曾從近 60 個交易日高點跌 18% 以上；近 3 個月營收年增率 > 近 12 個月
      check(r) {
        const b = bullOf(r);
        if (!b || !known(b.drop) || b.drop > DROP || !speedUp(b)) return null;
        return `股價從近 60 個交易日高點最多跌 ${Math.round(-b.drop * 1000) / 10}%，全公司仍淨買 ${lots(b.bought)} 張；${speedText(b)}${fallText(b)}`;
      },
    },
    {
      id: "high_buy", name: "營收新高＋買進", side: "bull", strength: "strong",
      // 全公司淨買 ≥ 1 張；當月營收創近 12 個月新高；近 3 個月營收年增率 > 近 12 個月
      check(r) {
        const b = bullOf(r);
        if (!b || !b.high || !speedUp(b)) return null;
        return `當月營收創近 12 個月新高，全公司淨買 ${lots(b.bought)} 張；${speedText(b)}`;
      },
    },
    {
      id: "add_10pct", name: "加碼達一成", side: "bull", strength: "weak",
      // 任一家族：本月自有股數(集中) 淨買 ≥ 上月持股的 10%，且 ≥ 10 張；全公司合計也是淨買（≥ 1 張）
      check(r) {
        const hits = bigAdders(r);
        if (!hits.length) return null;
        return hits.map((f) => `${f.name || "（未具名）"}家族買進 ${lots(f.bought)} 張，是原持股 ${lots(f.prev)} 張的 ${fmt(Math.round((f.bought / f.prev) * 1000) / 10)}%`).join("；")
          + (r.rest ? "" : "（舊資料：未含本月沒異動的家族成員）");
      },
    },
  ];

  // 結果記在 WeakMap，不寫進紀錄本身：個股查詢的紀錄會存到 GitHub，寫進去的話日後新增規則時會一直讀到舊結果
  function result(r) {
    let x = cache.get(r);
    if (!x) {
      const list = [];
      for (const rule of RULES) {
        const why = rule.check(r);
        if (why) list.push({ id: rule.id, name: rule.name, side: rule.side, strength: rule.strength, why });
      }
      // 排序用分數：多方加力道、空方減力道
      x = { list, score: list.reduce((s, y) => s + (y.side === "bull" ? 1 : -1) * WEIGHT[y.strength], 0) };
      cache.set(r, x);
    }
    return x;
  }
  const evaluate = (r) => result(r).list;
  const score = (r) => result(r).score;

  window.Signals = { evaluate, score, setMarket, setBull, addPrices, addStock, undecided, bullUndecided, companyNet, uniqueTidy, families, familyKeys, findCouples, pledgeFamilies, RULES };
})();

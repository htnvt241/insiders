// 股價 vs 內部人買賣圖
// 用法：InsiderChart.show(放圖的元素, { code, name, market, endY, endM })
//   endY / endM 是圖的「迄」年月（西元）；超過本月會自動改成本月，「起」= 迄往前 5 年（共 61 個月）
//   畫面一次顯示 3 年（37 個月），下方有縮圖，拖動藍色方框可以左右移動
// 資料：
//   月股價 → FinMind 一次抓完（失敗時改逐月問證交所／櫃買中心）；已結束的月份存到私人倉庫 price/代號.json
//   多空信號 → data/chart_signals/代號.json（爬蟲有申報表的公司，已預先算好）；其他公司用查到的申報表當場判斷（data/stock/代號.json 提供營收、跌幅、股數）
//   內部人 → 先用 data/history/代號.json（爬蟲存好的申報表預先算好）；標 source: "local" 且爬蟲最近有跑過，
//           就完全不問觀測站。其他情況才向觀測站查公告與明細（透過 Worker），和個股查詢共用私人倉庫 lookup/代號.json
// 張數只算「自有股數(集中)」＋「私募股數」；金額 = 張數 × 當月均價（估算）
(function () {
  const C = window.APP_CONFIG;
  const RULE_VER = window.InsiderParser.RULE_VER;
  const MONTHS = 60;                                     // 資料範圍：迄往前 60 個月，加上迄當月共 61 個月（5 年）
  const VIEW = 36;                                       // 畫面一次顯示：37 個月（3 年）
  const BOXES = 5;                                       // 上下方框框各最多 5 個
  const HOVER_MS = 1000;                                 // 滑鼠停留多久才顯示當月細節
  const PRICE_VER = 2;                                   // 均價算法版本：2 = 每日收盤價平均（跟 toalpha 相同）；改算法時加 1，舊的存檔會重抓

  // ── 小工具 ───────────────────────────────────────────────────────────
  const pad = (n) => String(n).padStart(2, "0");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const twNow = () => new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
  const num = (s) => { const v = parseFloat(String(s).replace(/,/g, "")); return isFinite(v) ? v : NaN; };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // 月份用一個整數表示：西元年 × 12 + (月 − 1)，方便加減
  const idxOf = (y, m) => y * 12 + m - 1;
  const yOf = (i) => Math.floor(i / 12), mOf = (i) => (i % 12) + 1;
  const rocKey = (i) => `${yOf(i) - 1911}${pad(mOf(i))}`;     // 個股查詢存檔用的 key，例 11511
  const wKey = (i) => `${yOf(i)}${pad(mOf(i))}`;              // 股價存檔用的 key，例 202511
  const nowIdx = () => { const d = twNow(); return idxOf(d.getFullYear(), d.getMonth() + 1); };
  const rocDate = (y, m, d) => `${y - 1911}/${pad(m)}/${pad(d)}`;
  const lastDay = (y, m) => new Date(y, m, 0).getDate();

  const fmtInt = (v) => Math.round(v).toLocaleString("en-US");
  const fmtZhang = (shares) => {                       // 股 → 張（不足 1 張時顯示小數）
    const z = shares / 1000;
    return Math.abs(z) >= 10 ? fmtInt(z) : z.toLocaleString("en-US", { maximumFractionDigits: 1 });
  };
  // 金額：1 億以上用「億」（小數 1 位，例 13.0億），其餘用「萬」
  const fmtWan = (amt) => (Math.abs(amt) >= 1e8 ? `${(amt / 1e8).toFixed(1)}億` : Math.round(amt / 1e4) ? `${fmtInt(amt / 1e4)}萬` : "0");
  const fmtBig = (amt) => {                            // 標題列用：1 億以上用「億」
    const sign = amt > 0 ? "+" : amt < 0 ? "−" : "";
    const a = Math.abs(amt);
    return sign + (a >= 1e8 ? `${(a / 1e8).toFixed(2)} 億` : `${fmtInt(a / 1e4)} 萬`);
  };
  // 股價：100 元以上取整數，以下小數 1 位（跟 toalpha 相同，例 75.6、61）
  const fmtPrice = (v) => (v >= 100 ? fmtInt(v) : v.toLocaleString("en-US", { maximumFractionDigits: 1 }));

  async function workerGet(path) {
    const res = await fetch(C.WORKER_URL.replace(/\/$/, "") + path);
    const ct = res.headers.get("Content-Type") || "";
    if (!res.ok) {
      let m = `HTTP ${res.status}`;
      if (ct.includes("json")) { try { m = (await res.json()).error || m; } catch (e) {} }
      throw new Error(m);
    }
    return ct.includes("json") ? res.json() : res.text();
  }

  // ── 月股價 ───────────────────────────────────────────────────────────
  // 回傳 { close: 月底收盤, avg: 當月均價（每日收盤價平均） }；那個月沒有交易（例如還沒上市）回傳 { close: null }
  async function fetchPrice(isOtc, code, i) {
    const y = yOf(i), m = mOf(i);
    let rows;
    if (isOtc) {
      const j = await workerGet(`/otcprice?co=${code}&y=${y}&m=${m}`);
      // 欄位：日期、成交張數(千股)、成交仟元、開盤、最高、最低、收盤…
      rows = (((j.tables || [])[0] || {}).data || []).map((r) => ({ vol: num(r[1]) * 1000, amt: num(r[2]) * 1000, close: num(r[6]) }));
    } else {
      const res = await fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${y}${pad(m)}01&stockNo=${code}&response=json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      // 欄位：日期、成交股數、成交金額、開盤、最高、最低、收盤…
      rows = (j.data || []).map((r) => ({ vol: num(r[1]), amt: num(r[2]), close: num(r[6]) }));
    }
    rows = rows.filter((r) => r.close > 0);
    if (!rows.length) return { close: null, v: PRICE_VER };
    const avg = rows.reduce((s, r) => s + r.close, 0) / rows.length;
    return { close: rows[rows.length - 1].close, avg: Math.round(avg * 100) / 100, v: PRICE_VER };
  }

  // ── 內部人：公告清單與明細 ──────────────────────────────────────────
  function toAnnouncement(r) {
    const m = (r.HYPERLINK || "").match(/year=(\d+)&month=(\d+)/);
    if (!m) return null;
    return {
      co_id: r.COMPANY_ID.trim(), co_name: r.COMPANY_NAME.trim(), market: r.TYPEK, industry: r.CODE_NAME || "",
      announce_time: `${r.CDATE} ${r.CTIME}`, subject: r.SUBJECT || "",
      data_year: +m[1], data_month: +m[2],
    };
  }
  async function fetchMonth(a) {
    const ym = `${a.data_year}${pad(a.data_month)}`;
    const html = await workerGet(`/detail?co=${a.co_id}&y=${a.data_year}&m=${a.data_month}`);
    const rid = `${a.co_id}-${ym}`;
    return {
      id: rid, ...a, ...window.InsiderParser.analyze(html), _ver: RULE_VER,
      src_url: `https://mopsov.twse.com.tw/mops/web/ajax_query6_1?encodeURIComponent=1&step=1&firstin=1&off=1&keyword4=&code1=&TYPEK2=&checkbtn=&queryName=co_id&inpuType=co_id&TYPEK=all&isnew=false&co_id=${a.co_id}&year=${a.data_year}&month=${pad(a.data_month)}`,
      _href: `detail.html?lk=${encodeURIComponent(rid)}`,
    };
  }

  // ── 每月統計 ─────────────────────────────────────────────────────────
  // 身分別縮短成框框用的寫法，例「董事(曄昌國際有限公司)之法人代表人」→「董事(法人代表)」
  function shortRole(role) {
    const s = role.replace(/\([^)]*\)/g, "");
    if (s.includes("配偶")) return s.split("之")[0].replace(/法人代表人$/, "") + "(配偶)";
    if (s.includes("利用他人名義")) return s.replace(/利用他人名義持有者$/, "").replace(/之?法人代表人$/, "") + "(他人名義)";
    if (s.endsWith("之法人代表人")) return s.replace(/之法人代表人$/, "") + "(法人代表)";
    return s;
  }
  function splitLabel(label) {                          // 「職稱/職稱: 姓名」→ { roles: [...], name }
    const i = label.lastIndexOf(": ");
    const roles = (i < 0 ? label : label.slice(0, i)).split("/");
    return { roles, name: i < 0 ? "" : label.slice(i + 2) };
  }
  function personText(label) {                          // 提示框用，例「承鑫投資有限公司(董事、其他)」
    const { roles, name } = splitLabel(label);
    return name ? `${name}(${roles.map(shortRole).join("、")})` : label;
  }

  // ── 框框裡的職稱（2026/12/18 與使用者訂的規則）──────────────────────
  // (1) 順位看「本體職稱」，只顯示這個人擁有的最高順位，該順位的職稱全部列出，依下表順序排：
  //       第一順位：董事長、副董事長、總經理、財務部門主管、會計部門主管
  //       第二順位：副總經理、大股東、協理
  //       第三順位：董事、獨立董事、常務董事、監察人、經理、副理、其他
  // (2) 附加身分寫成括號一個字：法人代表人→(法)、利用他人名義持有者→(他)、配偶及未成年子女→(配)。
  //     疊加時只留後者：法人代表＋他人名義→(他)、法人代表＋配偶→(配)。
  //     同一職稱依 本人、(法)、(他)、(配) 排列，完全一樣的只寫一次，例「董事長/董事長(他)」。
  // (3) 顯示的職稱少於 3 個：用簡稱（副總、副董、財務、會計，其餘寫全名）；
  //     3 個以上：每個職稱只寫第一個字，括號保留，例「董/董(他)/總(配)」。
  // (4) 配偶群組標籤「董事/副總經理(某人)之配偶及未成年子女」（沒有姓名）裡每個職稱都算 (配)，例「副總(配)」。
  // (5) 找不到歸屬的職稱或附加身分（不在上表、新格式…），整個職稱顯示「?」，代表規則要補，找 Claude 討論。
  const ROLE_TIERS = [
    ["董事長", "副董事長", "總經理", "財務部門主管", "會計部門主管"],
    ["副總經理", "大股東", "協理"],
    ["董事", "獨立董事", "常務董事", "監察人", "經理", "副理", "其他"],
  ];
  const ROLE_SHORT = { 副總經理: "副總", 副董事長: "副董", 財務部門主管: "財務", 會計部門主管: "會計" };
  const SUFFIXES = ["", "法", "他", "配"];                    // 同一職稱的排列順序
  const SP = "之配偶及未成年子女", LR = "之法人代表人", NM = "利用他人名義持有者";
  function parseRole(role, spouseGroup) {                     // 「董事長(某公司)之法人代表人」→ { base: "董事長", suf: "法" }
    let s = role.replace(/\([^)]*\)/g, ""), suf = "";
    if (s.endsWith(SP)) { suf = "配"; s = s.slice(0, -SP.length).replace(/之?法人代表人$/, ""); }
    else if (s.endsWith(NM)) { suf = "他"; s = s.slice(0, -NM.length).replace(/之?法人代表人$/, ""); }
    else if (s.endsWith(LR)) { suf = "法"; s = s.slice(0, -LR.length); }
    else if (spouseGroup) suf = "配";
    s = s.replace(/本人$/, "");
    const tier = ROLE_TIERS.findIndex((t) => t.includes(s));
    return tier < 0 ? null : { base: s, suf, tier, order: ROLE_TIERS[tier].indexOf(s) };
  }
  function boxRole(label) {
    const { roles, name } = splitLabel(label);
    const spouseGroup = !name && label.endsWith(SP);
    const parsed = roles.map((r) => parseRole(r, spouseGroup));
    if (!parsed.length || parsed.some((p) => !p)) return "?";
    const best = Math.min(...parsed.map((p) => p.tier));
    const seen = new Set(), list = [];
    for (const p of parsed.filter((q) => q.tier === best).sort((a, b) => a.order - b.order || SUFFIXES.indexOf(a.suf) - SUFFIXES.indexOf(b.suf))) {
      const k = p.base + "|" + p.suf;
      if (!seen.has(k)) { seen.add(k); list.push(p); }
    }
    const one = list.length >= 3;
    return list.map((p) => (one ? p.base[0] : ROLE_SHORT[p.base] || p.base) + (p.suf ? `(${p.suf})` : "")).join("/");
  }

  function monthStat(rec, price) {
    let buy = 0, sell = 0;
    const people = [];
    for (const p of window.Signals.uniqueTidy(rec)) {      // 夫妻都是內部人時，同一批股票只算一次
      const b = (p.inc[0] || 0) + (p.inc[2] || 0), s = (p.dec[0] || 0) + (p.dec[2] || 0);   // 第 1 項（集中）＋第 3 項（私募）
      if (!b && !s) continue;
      buy += b; sell += s;
      people.push({ label: p.label, net: b - s });
    }
    const net = buy - sell, dir = Math.sign(net);
    const same = people.filter((p) => Math.sign(p.net) === dir && dir !== 0).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    const avg = price && price.avg ? price.avg : null;
    return {
      buy, sell, net, top: same[0] || null, n: same.length, avg,
      buyAmt: avg ? buy * avg : 0, sellAmt: avg ? sell * avg : 0, netAmt: avg ? net * avg : 0,
    };
  }

  // ── 背景預先算好的資料（GitHub Actions 每天產生 data/history/代號.json）──
  async function loadHistory(code) {
    try {
      const res = await fetch(`data/history/${code}.json`, { cache: "no-cache" });   // 有變才重新下載
      return res.ok ? await res.json() : null;
    } catch (e) { return null; }
  }
  // 爬蟲最近有跑過嗎？（data/status.json 的 run_time）爬蟲只在每月 1~18 日跑，所以 19 日以後只要 18 日有跑過就算
  async function crawlFresh() {
    try {
      const res = await fetch("data/status.json", { cache: "no-cache" });
      if (!res.ok) return false;
      const m = String((await res.json()).run_time || "").match(/^(\d+)\/(\d+)\/(\d+)/);
      if (!m) return false;
      const run = new Date(+m[1], +m[2] - 1, +m[3]), now = twNow();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if ((today - run) / 86400000 <= 3) return true;
      return now.getDate() > 18 && run.getFullYear() === now.getFullYear() && run.getMonth() === now.getMonth() && run.getDate() >= 18;
    } catch (e) { return false; }
  }

  // 各月多空信號要的資料，圖表和個股查詢共用。回傳 data/chart_signals/代號.json（爬蟲有申報表的公司），沒有就是 null
  // 申報表不齊全、或不在名單上的公司，另外讀 data/stock/代號.json，才能當場判斷和營收有關的信號
  async function loadSignals(code) {
    const get = (dir) => fetch(`data/${dir}/${encodeURIComponent(code)}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const sig = await get("chart_signals");
    if (sig) window.Signals.addStock(code, sig);
    if (!sig || !sig.full) {
      const stock = await get("stock");
      if (stock) window.Signals.addStock(code, stock);
    }
    return sig;
  }
  // 當場判斷「大額淨賣出」要用的當月均價
  function givePrices(st) {
    window.Signals.addPrices(st.code, Object.fromEntries(Object.entries(st.prices).map(([k, p]) => [k, { a: p.avg }])));
  }

  function mergeHistory(st, h) {
    if (!h) return;
    if (h.rule_ver === RULE_VER) {
      for (const [k, v] of Object.entries(h.months || {})) {
        const old = st.recs[k];
        if (old && old._ver === RULE_VER && old.announce_time >= v.a) continue;   // 已存的比較新就用已存的
        st.recs[k] = {
          id: `${st.code}-${k}`, announce_time: v.a, _ver: RULE_VER, _hist: true,
          tidy: v.t.map(([label, i1, i3, d1, d3]) => ({ label, inc: [i1, 0, i3, 0, 0], dec: [d1, 0, d3, 0, 0] })),
        };
      }
    }
    if (h.price_ver === PRICE_VER) {
      for (const [k, v] of Object.entries(h.prices || {})) {
        const old = st.prices[k];
        if (!old || old.v !== PRICE_VER) st.prices[k] = { close: v.c, avg: v.a, v: PRICE_VER };
      }
    }
  }

  // ── 狀態與流程 ───────────────────────────────────────────────────────
  let runId = 0;
  function hide(el) { runId++; if (el) { el.hidden = true; el.innerHTML = ""; } }

  async function show(el, opts) {
    const id = ++runId;
    const alive = () => id === runId && el.isConnected && !el.hidden;
    const end = Math.min(idxOf(opts.endY, opts.endM), nowIdx()), start = end - MONTHS;
    const isOtc = /櫃|otc/i.test(opts.market || "");
    const st = {
      code: opts.code, name: opts.name || "", start, end, now: nowIdx(),
      prices: {}, recs: {}, ann: null, sig: null, histAnn: {}, msg: "載入中…", msgCls: "",
    };
    el.hidden = false;
    el.classList.add("ic-box");
    const redraw = () => { if (alive()) draw(el, st); };
    redraw();

    // 1. 先讀之前存過的（私人倉庫＋這台裝置）和背景預先算好的（data/history），有資料就先畫出來
    const [saved, prices, hist, fresh, sig] = await Promise.all([
      Store.loadLookup(opts.code).catch(() => ({})),
      Store.loadPrices(opts.code).catch(() => ({})),
      loadHistory(opts.code),
      crawlFresh(),
      loadSignals(opts.code),
    ]);
    if (!alive()) return;
    st.recs = saved; st.prices = prices;
    mergeHistory(st, hist);
    st.sig = sig;
    if (hist && hist.rule_ver === RULE_VER) for (const [k, v] of Object.entries(hist.months || {})) st.histAnn[k] = v.a;
    givePrices(st);
    // 爬蟲每次都會抓這家公司的申報表，而且最近有跑過 → 內部人資料已是最新，不用再問觀測站
    // （剛加入成交量名單的公司只有最近幾個月的申報表，sig.full 是 false，較早的月份仍要向觀測站查）
    const localOk = !!(hist && hist.source === "local" && hist.rule_ver === RULE_VER && fresh && !(sig && !sig.full));
    if (localOk) {
      st.ann = new Map(Object.entries(hist.months || {}).map(([k, v]) => [k, { announce_time: v.a }]));
    }
    st.msg = localOk ? "確認最新股價…" : "確認最新股價與申報資料…";
    redraw();

    // 2. 補抓缺少的股價與內部人資料（兩邊同時進行）
    const errors = [];
    await Promise.all([
      loadPrices(st, isOtc, alive, redraw).catch((e) => errors.push(`股價：${e.message}`)),
      localOk ? null : loadInsiders(st, alive, redraw).catch((e) => errors.push(`內部人：${e.message}`)),
    ]);
    if (!alive()) return;
    st.msg = errors.length ? `部分資料讀取失敗（${errors.join("；")}），可重新查詢再試一次` : "";
    st.msgCls = errors.length ? "err" : "";
    redraw();
  }

  // FinMind（台股開放資料平台）：一次取得一段期間的每日股價，上市、上櫃都有，網頁可以直接讀
  async function fetchFinMind(code, fromIdx, toIdx) {
    const s = `${yOf(fromIdx)}-${pad(mOf(fromIdx))}-01`, e = `${yOf(toIdx)}-${pad(mOf(toIdx))}-${pad(lastDay(yOf(toIdx), mOf(toIdx)))}`;
    const res = await fetch(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${code}&start_date=${s}&end_date=${e}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j.status !== 200 || !Array.isArray(j.data)) throw new Error(j.msg || "FinMind 回應異常");
    const byMonth = {};                                    // 依月份整理：月底收盤＋每日收盤價平均 = 當月均價
    for (const r of j.data) {
      if (!(r.close > 0)) continue;
      const k = r.date.slice(0, 4) + r.date.slice(5, 7);
      const m = byMonth[k] || (byMonth[k] = { sum: 0, days: 0, close: 0, date: "" });
      m.sum += r.close; m.days++;
      if (r.date > m.date) { m.date = r.date; m.close = r.close; }
    }
    const out = {};
    for (let i = fromIdx; i <= toIdx; i++) {
      const m = byMonth[wKey(i)];
      out[wKey(i)] = m ? { close: m.close, avg: Math.round((m.sum / m.days) * 100) / 100, v: PRICE_VER } : { close: null, v: PRICE_VER };
    }
    return out;
  }

  async function loadPrices(st, isOtc, alive, redraw) {
    const fresh = {};
    let failed = 0, done = 0;
    let need = [];
    for (let i = st.start; i <= st.end; i++) {
      const p = st.prices[wKey(i)];
      if (!p || p.v !== PRICE_VER || i >= st.now) need.push(i);   // 沒存過、算法舊了、或是本月（每次重抓）
    }
    // 先用 FinMind 一次抓完；失敗才改成逐月向證交所／櫃買中心查
    if (need.length) {
      try {
        const got = await fetchFinMind(st.code, need[0], need[need.length - 1]);
        if (!alive()) return;
        for (const i of need) {
          st.prices[wKey(i)] = got[wKey(i)];
          if (i < st.now) fresh[wKey(i)] = got[wKey(i)];
        }
        need = [];
      } catch (e) { /* 改用備援來源 */ }
    }
    try {
      for (const i of need) {
        try {
          const p = await fetchPrice(isOtc, st.code, i);
          if (!alive()) return;
          st.prices[wKey(i)] = p;
          if (i < st.now) fresh[wKey(i)] = p;              // 已結束的月份才存檔
        } catch (e) { failed++; }
        done++;
        if (done % 6 === 0) { st.priceMsg = `股價 ${done} / ${need.length}`; redraw(); }
        await sleep(isOtc ? 300 : 500);                    // 放慢速度，避免被證交所／櫃買中心封鎖
      }
    } finally {
      st.priceMsg = "";
      givePrices(st);
      if (Object.keys(fresh).length) Store.savePrices(st.code, st.name, fresh).catch(() => {});
    }
    redraw();
    if (failed) throw new Error(`${failed} 個月份抓不到`);
  }

  async function loadInsiders(st, alive, redraw) {
    // 資料年月 M 的公告在 M+1 月發布：公告日期區間 = 起月+1 的 1 日 ～ 迄月+1 的月底（不超過今天）
    const today = twNow();
    const annS = st.start + 1, annE = Math.min(st.end + 1, st.now);
    const byMonth = new Map();
    for (let s = annS; s <= annE; s += 12) {               // 觀測站一次最多查約 1 年
      const e = Math.min(s + 11, annE);
      let eDay = lastDay(yOf(e), mOf(e));
      if (e === st.now) eDay = Math.min(eDay, today.getDate());
      const j = await workerGet(`/search?co=${encodeURIComponent(st.code)}&s=${rocDate(yOf(s), mOf(s), 1)}&e=${rocDate(yOf(e), mOf(e), eDay)}`);
      if (!alive()) return;
      for (const r of j.data || []) {
        if (!(r.AN_NAME || "").includes("內部人持股異動")) continue;
        const a = toAnnouncement(r);
        if (!a) continue;
        const i = idxOf(a.data_year + 1911, a.data_month);
        if (i < st.start || i > st.end) continue;
        const k = rocKey(i);
        if (!byMonth.has(k) || byMonth.get(k).announce_time < a.announce_time) byMonth.set(k, a);   // 同一月份只留最新公告
      }
      await sleep(400);
    }
    st.ann = byMonth;
    redraw();

    // 已存過、公告時間相同、規則版本相同 → 直接用；其餘向觀測站抓明細
    const todo = [...byMonth.entries()].filter(([k, a]) => {
      const old = st.recs[k];
      return !(old && old.announce_time === a.announce_time && old._ver === RULE_VER);
    }).sort((x, y) => (x[0] < y[0] ? 1 : -1));            // 新的月份先抓
    const fresh = [];
    let failed = 0;
    const flush = () => {
      if (!fresh.length) return;
      Store.saveLookup(st.code, st.name, fresh.splice(0)).catch(() => {});
    };
    try {
      for (let n = 0; n < todo.length; n++) {
        const [k, a] = todo[n];
        st.insiderMsg = `內部人明細 ${n + 1} / ${todo.length}`;
        redraw();
        try {
          const rec = await fetchMonth(a);
          if (!alive()) return;
          st.recs[k] = rec;
          fresh.push(rec);
          try { localStorage.setItem("insiders_lookup_" + rec.id, JSON.stringify(rec)); } catch (e) {}
          if (fresh.length >= 6) flush();                  // 每抓 6 個月存一次，中途離開也不會白抓
        } catch (e) { if (!alive()) return; failed++; }
        await sleep(700);                                  // 放慢速度，避免觀測站封鎖
        if (!alive()) return;
      }
    } finally {
      st.insiderMsg = "";
      flush();
    }
    redraw();
    if (failed) throw new Error(`${failed} 個月份抓不到`);
  }

  // ── 畫圖 ─────────────────────────────────────────────────────────────
  // 圖的寬度跟著畫面寬度走（1 個座標單位 = 1 個像素），字才不會被放大；高度固定，和 toalpha 差不多
  const MIN_W = 760;                                     // 比這窄的畫面才整張等比例縮小
  let W = 1000, X0 = 70, X1 = 905;
  const Y = { legend: 22, boxTop: 34, boxH: 46, pTop: 100, pBot: 300, bBoxTop: 312, bTop: 384, bBot: 470, xLab: 494, yLab: 516 };
  const H = 524;
  const ROW = 21, BARS = 86, BARS_MIN = 56, PRICE_MIN = 200;   // 信號每列高度；柱圖高度（空間不夠時縮小）；股價區希望保留的高度
  const BARS_KEY = "insiders_chart_bars";                // 買賣柱圖收合與否，記在這台裝置
  const barsOpen = () => { try { return localStorage.getItem(BARS_KEY) !== "0"; } catch (e) { return true; } };
  // 圖上只寫第一個字；兩個「質押」信號首字相同，快速上升加箭頭；缺資料而無法判斷的寫「？」
  const sigChar = (g) => (g.id === "pledge_jump" ? "質↑" : g.name[0]);
  const LACK = {
    big_net_sell: "缺當月均價或已發行股數，無法判斷「大額淨賣出」",
    revenue: "月營收還沒公布或缺股價，無法判斷「逆勢買＋營收加速」「營收新高＋買進」",
  };
  // 某個月的多空信號 { list: [{ id, name, side, strength, why }], lack: [無法判斷的說明], fail: 信號資料讀不到 }
  //   ・爬蟲有申報表的月份：用預先算好的 data/chart_signals（預先計算的圖表資料沒有持股與質押，網頁無法自己算）
  //   ・其他（向觀測站查來的完整申報表）：當場用總表同一套規則判斷
  function monthSignals(st, k, rec) {
    const none = { list: [], lack: [] };
    if (!rec) return none;
    const h = st.histAnn[k];
    if (rec._hist || (st.sig && h && rec.announce_time <= h)) {
      if (!st.sig) return { ...none, fail: true };
      const list = (st.sig.months[k] || []).map(([id, why]) => ({ ...window.Signals.RULES.find((r) => r.id === id), why })).filter((g) => g.name);
      return { list, lack: (st.sig.lack[k] || []).map((x) => LACK[x]) };
    }
    const r = { ...rec, co_id: st.code, data_year: +k.slice(0, -2), data_month: +k.slice(-2) };
    const lack = [];
    if (window.Signals.undecided(r)) lack.push(LACK.big_net_sell);
    if (window.Signals.bullUndecided(r)) lack.push(LACK.revenue);
    return { list: window.Signals.evaluate(r), lack };
  }
  // 圖上由下往上的順序：空方、多方、無法判斷
  function sigTags(m) {
    const by = (side) => m.sigs.list.filter((g) => g.side === side).map((g) => ({ cls: `${g.side}-${g.strength}`, t: sigChar(g) }));
    return [...by("bear"), ...by("bull"), ...(m.sigs.lack.length ? [{ cls: "unknown", t: "？" }] : [])];
  }
  // 整張圖的總高度固定：信號列、柱圖、下方綠框要用的高度先扣掉，剩下的都給股價
  function layout(vis, hasSellBox, open) {
    const rows = Math.max(1, ...vis.map((m) => sigTags(m).length));
    Y.sBot = 476; Y.sTop = Y.sBot - rows * ROW;
    Y.bBot = Y.sTop - 7;
    const gap = hasSellBox ? 12 + Y.boxH + (open ? 22 : 10) : open ? 30 : 24;
    let bars = open ? BARS : 0;
    const price = () => Y.bBot - bars - gap - Y.pTop;
    if (open && price() < PRICE_MIN) bars = Math.max(BARS_MIN, bars - (PRICE_MIN - price()));
    Y.bTop = Y.bBot - bars;
    Y.pBot = Y.bTop - gap;
    Y.bBoxTop = Y.pBot + 12;
  }
  const FS = 15;                                         // 圖裡的字體大小（像素），要和 style.css 的 .ic-svg text 相同
  const MIN_SHARE = 0.05;                                // 淨額未達全圖最大淨額的 5% 就不畫框框
  // 估計文字寬度（中文字約 1 個字高、英數約 0.6 個字高），太寬時壓縮到框框寬度內
  const textW = (t, size) => [...t].reduce((s, c) => s + (c.charCodeAt(0) > 255 ? size : size * 0.6), 0);
  const fit = (t, size, max) => (textW(t, size) > max ? ` textLength="${max}" lengthAdjust="spacingAndGlyphs"` : "");
  // 顏色從 style.css 的變數讀取，日間／夜間各有一套（每次畫圖時重新讀）
  let RED, GREEN, LINE, BAND, FILL, HL, CARD;
  function readColors() {
    const css = getComputedStyle(document.documentElement), v = (k) => css.getPropertyValue(k).trim();
    RED = v("--ic-red"); GREEN = v("--ic-green"); LINE = v("--ic-line"); BAND = v("--ic-band");
    FILL = v("--ic-fill"); HL = v("--ic-hl"); CARD = v("--card");
  }
  // 切換日間／夜間時，畫面上的圖用新配色重畫
  window.addEventListener("themechange", () => {
    for (const el of document.querySelectorAll(".ic-box")) if (el._icSt && !el.hidden) draw(el, el._icSt);
  });

  function niceTicks(min, max, count) {
    const span = max - min || Math.abs(max) || 1;
    const raw = span / count, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw);
    const ticks = [];
    for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) ticks.push(+v.toFixed(6));
    return ticks;
  }

  function draw(el, st) {
    el._icSt = st;
    readColors();
    W = Math.max(MIN_W, Math.floor(el.clientWidth - 26));
    X0 = 70; X1 = W - 95;
    if (!el._icRO && window.ResizeObserver) {             // 視窗大小改變時重畫
      let lastW = el.clientWidth, t = null;
      el._icRO = new ResizeObserver(() => {
        if (el.hidden || Math.abs(el.clientWidth - lastW) < 4) return;
        lastW = el.clientWidth; clearTimeout(t);
        t = setTimeout(() => { if (el._icSt && !el.hidden) draw(el, el._icSt); }, 150);
      });
      el._icRO.observe(el);
    }
    const months = [];
    for (let i = st.start; i <= st.end; i++) {
      const k = rocKey(i), rec = st.recs[k], price = st.prices[wKey(i)] || null;
      months.push({ i, k, rec, price, reported: !!rec, stat: rec ? monthStat(rec, price) : null, sigs: monthSignals(st, k, rec) });
    }
    // 尚未申報：確認過公告清單後，仍然沒有資料的月份（還沒上市、也沒有任何申報的早期月份除外）
    const firstKnown = months.find((m) => m.reported || (m.price && m.price.close));
    for (const m of months) m.pending = !!st.ann && !m.reported && !!firstKnown && m.i >= firstKnown.i;
    const reportedList = months.filter((m) => m.reported);
    const lastReported = reportedList.length ? reportedList[reportedList.length - 1] : null;

    // 標題列：近 6／12 個月（從最後一個已申報月份往回算）
    const recent = (len) => {
      if (!lastReported) return null;
      const from = lastReported.i - len + 1;
      let amt = 0, sh = 0;
      for (const m of reportedList) if (m.i >= from) { amt += m.stat.netAmt; sh += m.stat.net; }
      return `<b class="${amt > 0 ? "up" : amt < 0 ? "down" : ""}">${fmtBig(amt)}</b>（${sh > 0 ? "+" : sh < 0 ? "−" : ""}${fmtInt(Math.abs(sh) / 1000)} 張）`;
    };
    // 可視範圍：預設是最右邊（最新的 3 年）
    const span = Math.min(VIEW, st.end - st.start);
    if (st.vEnd == null || st.vEnd > st.end || st.vEnd - span < st.start) st.vEnd = st.end;
    const busy = [st.msg, st.priceMsg, st.insiderMsg].filter(Boolean).join("　");
    const head = `
      <div class="ic-head">
        <span class="ic-title">內部人買賣</span>
        <span class="ic-sub">董事、監察人、經理人、大股東在集中市場與私募的買賣${lastReported ? `・申報至 ${yOf(lastReported.i)}/${pad(mOf(lastReported.i))}` : ""}</span>
        <span class="ic-state ${st.msgCls}">${esc(busy)}</span>
      </div>
      <div class="ic-sum">${lastReported ? `近 6 個月淨買賣 ${recent(6)}　　近 12 個月 ${recent(12)}` : "&nbsp;"}</div>`;

    const renderMain = () => {
    // 主圖只畫可視範圍內的月份；刻度、框框、柱子高度都依可視範圍計算
    const vStart = st.vEnd - span, n = span + 1, step = (X1 - X0) / (n - 1);
    const x = (i) => X0 + (i - vStart) * step;
    const vis = months.filter((m) => m.i >= vStart && m.i <= st.vEnd);
    const showBars = barsOpen();
    const nets = vis.filter((m) => m.stat && m.stat.net !== 0 && m.price && m.price.close);
    const top1 = Math.max(1, ...nets.map((m) => Math.abs(m.stat.netAmt)));
    layout(vis, nets.some((m) => m.stat.net < 0 && -m.stat.netAmt >= top1 * MIN_SHARE), showBars);
    // 股價座標
    const closes = vis.filter((m) => m.price && m.price.close).map((m) => m.price.close);
    let svg = "";
    if (closes.length) {
      const lo = Math.min(...closes), hi = Math.max(...closes), padv = (hi - lo) * 0.08 || hi * 0.05;
      const ticks = niceTicks(Math.max(0, lo - padv), hi + padv, 3);
      const vMin = Math.min(ticks[0], lo - padv), vMax = Math.max(ticks[ticks.length - 1], hi + padv);
      const yP = (v) => Y.pBot - ((v - vMin) / (vMax - vMin)) * (Y.pBot - Y.pTop);

      // 尚未申報的灰色區塊（連續月份合併）
      const runs = [];
      for (const m of vis) {
        if (!m.pending) continue;
        const last = runs[runs.length - 1];
        if (last && last.to === m.i - 1) last.to = m.i; else runs.push({ from: m.i, to: m.i });
      }
      for (const r of runs) {
        const xa = x(r.from) - step / 2, xb = x(r.to) + step / 2, xc = (xa + xb) / 2;
        svg += `<rect x="${xa}" y="${Y.pTop - 8}" width="${xb - xa}" height="${Y.sBot - Y.pTop + 8}" fill="${BAND}"/>`;
        svg += `<text x="${xc}" y="${Y.pTop + 14}" class="ic-pend" text-anchor="middle">尚未</text><text x="${xc}" y="${Y.pTop + 34}" class="ic-pend" text-anchor="middle">申報</text>`;
      }
      // 格線與股價刻度
      for (const t of ticks) {
        if (t < vMin || t > vMax) continue;
        svg += `<line x1="${X0}" x2="${X1}" y1="${yP(t)}" y2="${yP(t)}" class="ic-grid"/><text x="${X0 - 8}" y="${yP(t) + 4}" text-anchor="end" class="ic-axis">${fmtPrice(t)}</text>`;
      }
      // 年份分隔線
      for (const m of vis) if (mOf(m.i) === 1) svg += `<line x1="${x(m.i)}" x2="${x(m.i)}" y1="${Y.pTop - 8}" y2="${Y.pBot}" class="ic-grid dash"/>`;

      // 收盤價折線＋底色
      const pts = vis.filter((m) => m.price && m.price.close).map((m) => [x(m.i), yP(m.price.close)]);
      const line = pts.map((p, j) => `${j ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
      svg += `<defs><linearGradient id="icFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${FILL}" stop-opacity=".32"/><stop offset="1" stop-color="${FILL}" stop-opacity="0"/></linearGradient></defs>`;
      svg += `<path d="${line}L${pts[pts.length - 1][0]},${Y.pBot}L${pts[0][0]},${Y.pBot}Z" fill="url(#icFill)"/>`;
      svg += `<path d="${line}" fill="none" stroke="${LINE}" stroke-width="3.2" stroke-linejoin="round"/>`;
      const lp = pts[pts.length - 1], lastClose = vis.filter((m) => m.price && m.price.close).pop().price.close;
      svg += `<circle cx="${lp[0]}" cy="${lp[1]}" r="4.5" fill="${LINE}"/><text x="${lp[0] + 8}" y="${lp[1] + 5}" class="ic-last">${fmtPrice(lastClose)}</text>`;

      // 淨買賣圓點：圓越大金額越大
      const withNet = vis.filter((m) => m.stat && m.stat.net !== 0 && m.price && m.price.close);
      const maxNet = Math.max(1, ...withNet.map((m) => Math.abs(m.stat.netAmt)));
      const rOf = (m) => 4 + 10 * Math.sqrt(Math.abs(m.stat.netAmt) / maxNet);

      // 框框：淨買金額前 5 名在上方、淨賣前 5 名在下方
      //   ・淨額未達畫面上最大淨額 5% 的月份不畫框（例如欣興有上億的賣超，幾百萬的買超就不畫）
      //   ・框的寬度隨字數變化；放在對應月份的正上（下）方，互相擋到就往旁邊推
      //   ・一排放不下時，先拿掉金額最小的
      const boxes = (list, top) => {
        const color = top ? RED : GREEN, gap = 10, L = X0 - 30, R = W - 8;
        let items = list.filter((m) => Math.abs(m.stat.netAmt) >= maxNet * MIN_SHARE).slice(0, BOXES).map((m) => {
          const t = m.stat.top ? boxRole(m.stat.top.label) : "";   // 職稱規則見 boxRole
          const title = t + (m.stat.n > 1 ? ` 等 ${m.stat.n} 人` : "");
          const val = `均 ${fmtPrice(m.stat.avg || 0)}・淨${top ? "買" : "賣"} ${fmtWan(Math.abs(m.stat.netAmt))}`;
          const w = Math.ceil(Math.max(textW(title, FS), textW(val, FS))) + 26;
          return { m, title, val, w: Math.min(w, R - L), px: x(m.i) };
        });
        const total = () => items.reduce((s2, it) => s2 + it.w, 0) + gap * Math.max(0, items.length - 1);
        while (items.length && total() > R - L) {
          const small = items.reduce((a, b) => (Math.abs(a.m.stat.netAmt) <= Math.abs(b.m.stat.netAmt) ? a : b));
          items = items.filter((it) => it !== small);
        }
        items.sort((a, b) => a.px - b.px);
        let prev = L - gap;                                 // 由左往右：盡量放在月份正上方，不重疊
        for (const it of items) { it.left = Math.max(it.px - it.w / 2, prev + gap); prev = it.left + it.w; }
        let next = R + gap;                                 // 由右往左：超出右邊就往左推
        for (const it of [...items].reverse()) { it.left = Math.min(it.left, next - gap - it.w); next = it.left; }
        let out = "";
        for (const it of items) {
          const { m } = it, by = top ? Y.boxTop : Y.bBoxTop, cx = it.left + it.w / 2;
          const py = yP(m.price.close), ly = top ? by + Y.boxH : by;
          out += `<line x1="${cx}" y1="${ly}" x2="${it.px}" y2="${top ? py - rOf(m) : py + rOf(m)}" stroke="${color}" stroke-width="1" opacity=".75"/>`;
          out += `<rect x="${it.left}" y="${by}" width="${it.w}" height="${Y.boxH}" rx="4" class="ic-boxr" stroke="${color}"/>`;
          out += `<text x="${cx}" y="${by + 20}" text-anchor="middle" class="ic-bt"${fit(it.title, FS, it.w - 10)}>${esc(it.title)}</text>`;
          out += `<text x="${cx}" y="${by + 39}" text-anchor="middle" class="ic-bv" style="fill:${color}"${fit(it.val, FS, it.w - 10)}>${it.val}</text>`;
        }
        return out;
      };
      svg += boxes(withNet.filter((m) => m.stat.net > 0).sort((a, b) => b.stat.netAmt - a.stat.netAmt), true);
      svg += boxes(withNet.filter((m) => m.stat.net < 0).sort((a, b) => a.stat.netAmt - b.stat.netAmt), false);
      for (const m of withNet) {
        svg += `<circle cx="${x(m.i)}" cy="${yP(m.price.close)}" r="${rOf(m).toFixed(1)}" fill="${m.stat.net > 0 ? RED : GREEN}" stroke="${CARD}" stroke-width="1.2"/>`;
      }
    } else if (!st.msg) {
      svg += `<text x="${(X0 + X1) / 2}" y="${(Y.pTop + Y.pBot) / 2}" text-anchor="middle" class="ic-axis">這段期間抓不到股價資料</text>`;
    }

    if (showBars) {
    // 下方柱子：每月買進（紅、往上）與賣出（綠、往下）金額
    const maxBuy = Math.max(0, ...vis.map((m) => (m.stat ? m.stat.buyAmt : 0)));
    const maxSell = Math.max(0, ...vis.map((m) => (m.stat ? m.stat.sellAmt : 0)));
    const total = maxBuy + maxSell;
    const y0 = total ? Y.bTop + (Y.bBot - Y.bTop) * (maxBuy / total) : (Y.bTop + Y.bBot) / 2;
    const k = total ? (Y.bBot - Y.bTop) / total : 0;
    const bw = Math.max(3, step * 0.55);
    svg += `<line x1="${X0 - step / 2}" x2="${X1 + step / 2}" y1="${y0}" y2="${y0}" class="ic-zero"/>`;
    let maxBuyM = null, maxSellM = null;
    for (const m of vis) {
      if (!m.stat) continue;
      if (m.stat.buyAmt > 0) {
        svg += `<rect x="${x(m.i) - bw / 2}" y="${y0 - m.stat.buyAmt * k}" width="${bw}" height="${m.stat.buyAmt * k}" fill="${RED}" opacity=".85"/>`;
        if (!maxBuyM || m.stat.buyAmt > maxBuyM.stat.buyAmt) maxBuyM = m;
      }
      if (m.stat.sellAmt > 0) {
        svg += `<rect x="${x(m.i) - bw / 2}" y="${y0}" width="${bw}" height="${m.stat.sellAmt * k}" fill="${GREEN}" opacity=".85"/>`;
        if (!maxSellM || m.stat.sellAmt > maxSellM.stat.sellAmt) maxSellM = m;
      }
    }
    if (maxBuyM) svg += `<text x="${x(maxBuyM.i)}" y="${y0 - maxBuyM.stat.buyAmt * k - 4}" text-anchor="middle" class="ic-bl" style="fill:${RED}">${fmtWan(maxBuyM.stat.buyAmt)}</text>`;
    // 最大賣出金額標在柱子右邊（放下面會壓到月份數字）
    if (maxSellM) svg += `<text x="${x(maxSellM.i) + bw / 2 + 3}" y="${Math.min(y0 + maxSellM.stat.sellAmt * k, Y.bBot) - 2}" text-anchor="start" class="ic-bl" style="fill:${GREEN}">${fmtWan(maxSellM.stat.sellAmt)}</text>`;
    svg += `<text x="${X1 + step / 2 + 10}" y="${Y.bTop + 10}" class="ic-axis">買進 ↑</text><text x="${X1 + step / 2 + 10}" y="${Y.bBot}" class="ic-axis">賣出 ↓</text>`;
    }
    // 收合／展開買賣柱圖的三角形
    const ty = showBars ? Y.bTop + 14 : Y.bBot - 4;
    svg += `<g class="ic-toggle" role="button" tabindex="0" aria-expanded="${showBars}"><title>${showBars ? "收合" : "展開"}買賣金額柱圖</title>
      <rect x="0" y="${ty - 16}" width="${X0 - step / 2 - 4}" height="22" fill="transparent"/>
      <path d="${showBars ? `M4,${ty - 10}h12l-6,9z` : `M6,${ty - 12}v12l9,-6z`}"/><text x="20" y="${ty}">金額</text></g>`;

    // 多空信號：每月一欄，由下往上疊
    svg += `<rect x="${X0 - step / 2}" y="${Y.sTop - 3}" width="${X1 - X0 + step}" height="${Y.sBot - Y.sTop + 4}" class="ic-sigbg"/>`;
    svg += `<text x="${X0 - step / 2 - 6}" y="${Y.sBot - 5}" text-anchor="end" class="ic-axis">信號</text>`;
    let any = false;
    for (const m of vis) {
      sigTags(m).forEach((g, j) => {
        any = true;
        const w = Math.min(step - 3, g.t.length > 1 ? 29 : 23), y = Y.sBot - (j + 1) * ROW + 1;
        svg += `<g class="ic-sig ${g.cls}"><rect x="${x(m.i) - w / 2}" y="${y}" width="${w}" height="${ROW - 2}" rx="4"/><text x="${x(m.i)}" y="${y + 14.5}" text-anchor="middle">${g.t}</text></g>`;
      });
    }
    const failed = vis.some((m) => m.sigs.fail);
    if (!any && !st.msg) svg += `<text x="${(X0 + X1) / 2}" y="${Y.sBot - 5}" text-anchor="middle" class="ic-pend">${failed ? "多空信號資料讀取失敗，請重新整理網頁再試" : "這段期間沒有多空信號"}</text>`;

    // 橫軸：月份與年份
    for (const m of vis) {
      svg += `<text x="${x(m.i)}" y="${Y.xLab}" text-anchor="middle" class="ic-axis">${mOf(m.i)}</text>`;
      if (mOf(m.i) === 1) svg += `<text x="${x(m.i)}" y="${Y.yLab}" text-anchor="middle" class="ic-year">${yOf(m.i)}</text>`;
      // 第一個月也標年份；離下一個 1 月太近時，年份往左靠，避免和下一年重疊
      else if (m.i === vStart) svg += `<text x="${mOf(m.i) >= 11 ? x(m.i) + 6 : x(m.i)}" y="${Y.yLab}" text-anchor="${mOf(m.i) >= 11 ? "end" : "middle"}" class="ic-year">${yOf(m.i)}</text>`;
    }
    svg += `<text x="${X1 + step / 2 + 8}" y="${Y.xLab}" class="ic-axis">月</text>`;

    // 圖例
    svg += `<g class="ic-legend" transform="translate(${X0 + 120},${Y.legend})">
      <line x1="0" x2="22" y1="-5" y2="-5" stroke="${LINE}" stroke-width="3.2"/><text x="28" y="0">月底收盤</text>
      <circle cx="116" cy="-5" r="6" fill="${RED}"/><circle cx="131" cy="-5" r="6" fill="${GREEN}"/><text x="144" y="0">內部人淨買／淨賣（圓越大金額越大）</text>
      <rect x="436" y="-12" width="10" height="14" fill="${RED}"/><rect x="449" y="-12" width="10" height="14" fill="${GREEN}"/><text x="466" y="0">買進／賣出金額</text>
    </g>`;

    // 滑鼠感應區（每個月一條，停留 1 秒顯示細節）
    for (const m of vis) {
      svg += `<rect class="ic-hit" data-i="${m.i}" x="${x(m.i) - step / 2}" y="${Y.pTop - 8}" width="${step}" height="${Y.yLab - Y.pTop + 8}" fill="transparent"/>`;
    }
    svg += `<rect class="ic-hl" x="0" y="${Y.pTop - 8}" width="${step}" height="${Y.sBot - Y.pTop + 8}" fill="${HL}" visibility="hidden" pointer-events="none"/>`;

    return svg;
    };
    const plain = `白線是月底收盤價；紅點是內部人當月淨買、綠點是淨賣，圓越大金額越大。上方紅框、下方綠框是淨買（淨賣）金額最大的前 ${BOXES} 個月，寫的是買（賣）最多那個人的職位、當月均價與淨額（「等 N 人」表示金額是 N 位內部人的合計）。下方柱子是每月買進（紅）與賣出（綠）的金額，按左邊的三角形可以收合，把空間讓給股價。最下面一列是各月的多空信號，規則和顏色與總表相同，只寫第一個字：群＝群聚賣出、質＝質押比例過高、質↑＝質押比例快速上升、大＝大額淨賣出、逆＝逆勢買＋營收加速、營＝營收新高＋買進、加＝加碼達一成；「？」是缺資料、無法判斷。信號畫在交易發生的月份，但申報表要到下個月才公告。張數只算「自有股數(集中)」與「私募股數」；金額 = 張數 × 當月均價（每日收盤價的平均），是估算值（私募的實際價格通常比市價低）。灰色區塊是觀測站還沒有申報資料的月份（內部人每月 15 日前申報上個月）。滑鼠停在某個月份上 1 秒，會顯示當月的詳細資料。圖下方的縮圖是近 5 年的股價走勢，拖動藍色方框可以左右移動，看不同的 3 年；框框、刻度和柱子高度會依畫面上的 3 年重新計算，「近 6／12 個月」則固定以最近申報月份計算。`;
    const open = el.dataset.plainOpen === "1";
    const hasNav = st.end - st.start > span;              // 資料比 3 年長才需要下方縮圖
    el.innerHTML = `${head}
      <div class="ic-svgwrap"><div class="ic-main"></div><div class="ic-tip" hidden></div></div>
      ${hasNav ? `<svg viewBox="0 0 ${W} ${NAV_H}" class="ic-nav" role="slider" aria-label="拖動藍色方框，左右移動圖表的時間範圍">${navSvg(months, st)}</svg>` : ""}
      <div class="ic-plain ${open ? "open" : ""}"><span class="ic-tag">白話</span><span class="ic-text">${plain}</span><button type="button" class="ic-more">${open ? "收合 ▴" : "展開 ▾"}</button></div>`;
    el.querySelector(".ic-more").onclick = () => { el.dataset.plainOpen = open ? "0" : "1"; draw(el, st); };

    // 主圖（拖動縮圖時只重畫這一塊）
    const tip = el.querySelector(".ic-tip"), mainEl = el.querySelector(".ic-main");
    let timer = null;
    const paintMain = () => {
      clearTimeout(timer); tip.hidden = true;
      mainEl.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="ic-svg" role="img" aria-label="股價 vs 內部人買賣圖">${renderMain()}</svg>`;
      const hl = mainEl.querySelector(".ic-hl"), svgEl = mainEl.querySelector(".ic-svg");
      const showTip = (rect) => {
        const m = months[+rect.dataset.i - st.start];
        hl.setAttribute("x", rect.getAttribute("x")); hl.setAttribute("visibility", "visible");
        tip.innerHTML = tipHtml(m, st);
        tip.hidden = false;
        const box = svgEl.getBoundingClientRect(), r = rect.getBoundingClientRect();
        const left = r.left - box.left + r.width + 8;
        tip.style.left = (left + tip.offsetWidth > box.width ? Math.max(0, r.left - box.left - tip.offsetWidth - 8) : left) + "px";
        tip.style.top = Math.max(0, Math.min(box.height * 0.32, box.height - tip.offsetHeight)) + "px";
      };
      const hideTip = () => { clearTimeout(timer); tip.hidden = true; hl.setAttribute("visibility", "hidden"); };
      for (const rect of mainEl.querySelectorAll(".ic-hit")) {
        rect.addEventListener("mouseenter", () => { clearTimeout(timer); timer = setTimeout(() => showTip(rect), HOVER_MS); });
        rect.addEventListener("mouseleave", hideTip);
        rect.addEventListener("click", () => { clearTimeout(timer); showTip(rect); });   // 手機：點一下就顯示
      }
      svgEl.addEventListener("mouseleave", hideTip);
      const tg = mainEl.querySelector(".ic-toggle");
      const flip = () => { try { localStorage.setItem(BARS_KEY, barsOpen() ? "0" : "1"); } catch (e) {} paintMain(); };
      if (tg) { tg.addEventListener("click", flip); tg.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } }); }
    };
    paintMain();

    // 下方縮圖：拖動藍色方框（或點縮圖上任一處）改變可視範圍
    const nav = el.querySelector(".ic-nav");
    if (!nav) return;
    const total = st.end - st.start, nStep = (X1 - X0) / total;
    const win = nav.querySelector(".ic-win");
    const placeWin = () => {
      win.setAttribute("x", X0 + (st.vEnd - span - st.start) * nStep - nStep / 2);
      win.setAttribute("width", span * nStep + nStep);
    };
    placeWin();
    const toUnits = (ev) => { const r = nav.getBoundingClientRect(); return ((ev.clientX - r.left) / r.width) * W; };
    let grab = null, raf = 0;
    const moveTo = (leftX) => {                          // leftX：方框左緣的位置 → 換算成可視範圍的最後一個月
      const vs = Math.round((leftX + nStep / 2 - X0) / nStep) + st.start;
      const ve = Math.max(st.start + span, Math.min(st.end, vs + span));
      if (ve === st.vEnd) return;
      st.vEnd = ve; placeWin();
      cancelAnimationFrame(raf); raf = requestAnimationFrame(paintMain);
    };
    nav.addEventListener("pointerdown", (ev) => {
      const ux = toUnits(ev), wx = +win.getAttribute("x"), ww = +win.getAttribute("width");
      grab = ux >= wx && ux <= wx + ww ? ux - wx : ww / 2;    // 點在方框外：方框中心移到點的位置
      nav.setPointerCapture(ev.pointerId);
      nav.classList.add("dragging");
      moveTo(ux - grab);
      ev.preventDefault();
    });
    nav.addEventListener("pointermove", (ev) => { if (grab != null) moveTo(toUnits(ev) - grab); });
    const stop = () => { grab = null; nav.classList.remove("dragging"); };
    nav.addEventListener("pointerup", stop);
    nav.addEventListener("pointercancel", stop);
  }

  // 下方縮圖：整段 5 年的股價走勢（灰色）、年份，以及代表目前畫面的藍色方框
  const NAV_H = 58;
  function navSvg(months, st) {
    const total = st.end - st.start, nStep = (X1 - X0) / total;
    const nx = (i) => X0 + (i - st.start) * nStep;
    const top = 4, bot = NAV_H - 20;
    let out = `<rect x="${X0 - nStep / 2}" y="${top}" width="${X1 - X0 + nStep}" height="${bot - top}" class="ic-nav-bg"/>`;
    const pm = months.filter((m) => m.price && m.price.close);
    if (pm.length) {
      const cs = pm.map((m) => m.price.close), lo = Math.min(...cs), hi = Math.max(...cs);
      const ny = (v) => bot - 3 - ((v - lo) / (hi - lo || 1)) * (bot - top - 8);
      const line = pm.map((m, j) => `${j ? "L" : "M"}${nx(m.i).toFixed(1)},${ny(m.price.close).toFixed(1)}`).join("");
      out += `<path d="${line}L${nx(pm[pm.length - 1].i)},${bot}L${nx(pm[0].i)},${bot}Z" class="ic-nav-area"/>`;
      out += `<path d="${line}" class="ic-nav-line"/>`;
    }
    for (const m of months) {
      if (mOf(m.i) !== 1) continue;
      out += `<line x1="${nx(m.i)}" x2="${nx(m.i)}" y1="${top}" y2="${bot}" class="ic-grid dash"/>`;
      out += `<text x="${nx(m.i)}" y="${NAV_H - 5}" text-anchor="middle" class="ic-nav-year">${yOf(m.i)}</text>`;
    }
    out += `<rect class="ic-win" x="0" y="${top}" width="0" height="${bot - top}" rx="3"/>`;
    return out;
  }

  function tipHtml(m, st) {
    const ym = `${yOf(m.i)}/${pad(mOf(m.i))}`;
    const p = m.price;
    const priceLine = p && p.close ? `${m.i >= st.now ? "最新收盤" : "月底收盤"} ${fmtPrice(p.close)}・當月均價 ${p.avg.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "這個月沒有股價資料";
    if (m.pending) return `<b>${ym}</b><div>${priceLine}</div><div class="muted">尚未申報（觀測站還沒有這個月的申報資料）</div>`;
    if (!m.stat) return `<b>${ym}</b><div>${priceLine}</div>${st.ann ? "" : '<div class="muted">資料確認中…</div>'}`;
    const s = m.stat;
    // 申報表是下個月才公告，當月還看不到，所以把公告日寫出來
    const ann = String(m.rec.announce_time || "").match(/^(\d+)\/(\d+)\/(\d+)/);
    const title = `<b>${ym}</b>${ann ? `<span class="muted">　申報表 ${+ann[1] + 1911}/${ann[2]}/${ann[3]} 公告</span>` : ""}`;
    const sigs = m.sigs.list.map((g) => `<div class="ic-tipsig"><span class="sig ${g.side}-${g.strength}">${esc(g.name)}</span> ${esc(g.why)}</div>`).join("")
      + m.sigs.lack.map((t) => `<div class="ic-tipsig muted">？ ${t}</div>`).join("")
      + (m.sigs.fail ? '<div class="ic-tipsig muted">多空信號資料讀取失敗</div>' : "");
    if (!s.buy && !s.sell) return `${title}<div>${priceLine}</div><div class="muted">本月內部人沒有集中市場或私募的買賣</div>${sigs}`;
    const amt = (v) => (s.avg ? `≈ ${fmtWan(v)}` : "");
    const word = s.net > 0 ? "淨買" : s.net < 0 ? "淨賣" : "買賣相抵";
    return `${title}<div>${priceLine}</div>
      <div>內部人買進 ${fmtZhang(s.buy)} 張 ${amt(s.buyAmt)}</div>
      <div>內部人賣出 ${fmtZhang(s.sell)} 張 ${amt(s.sellAmt)}</div>
      <div class="${s.net > 0 ? "up" : s.net < 0 ? "down" : ""}">${word} ${fmtZhang(Math.abs(s.net))} 張 ${amt(Math.abs(s.netAmt))}</div>
      ${s.top ? `<div>${s.net > 0 ? "買" : "賣"}最多：${esc(personText(s.top.label))} ${word} ${fmtZhang(Math.abs(s.top.net))} 張</div>` : ""}${sigs}`;
  }

  window.InsiderChart = { show, hide, idxOf, nowIdx, loadSignals };
})();

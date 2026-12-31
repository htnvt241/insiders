// 指定個股：透過 Cloudflare Worker 即時到觀測站查詢單一個股（不限是否已抓取過），結果顯示在總表
(function () {
  const C = window.APP_CONFIG;
  const $ = (s) => document.querySelector(s);
  const { esc, setRecords } = window.App;
  const msg = (text, cls) => window.App.setMsg(text, cls);
  const LK_KEY = "insiders_lookup_";       // 查詢結果暫存在瀏覽器，供「網頁整理資料」頁讀取
  // 整理規則版本放在 parser.js（InsiderParser.RULE_VER），圖表也共用
  const RULE_VER = window.InsiderParser.RULE_VER;
  const MAX_MONTHS = 24;                   // 指定年月區間最長幾個月
  let companies = null, selected = null, runId = 0;

  const pad = (n) => String(n).padStart(2, "0");
  const twNow = () => new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
  const roc = (d) => `${d.getFullYear() - 1911}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  // ── 股票代號提示清單 ──────────────────────────────────────────────────
  async function loadCompanies() {
    if (!companies) {
      // 公司清單很少變動：同一天只下載一次，其餘沿用瀏覽器存過的
      try { companies = await (await fetch("data/companies.json?d=" + roc(twNow()).replace(/\//g, ""))).json(); }
      catch (e) { companies = []; }
    }
    return companies;
  }

  async function showList() {
    const q = $("#lkCode").value.trim();
    const list = $("#lkList");
    selected = null;
    if (!q) { list.hidden = true; return; }
    const all = await loadCompanies();
    // 依「市場+產業」分組（像觀測站一樣），組內依代號排序
    const hits = all.filter(([code, name]) => code.startsWith(q) || name.includes(q)).slice(0, 80)
      .sort((a, b) => (a[2] + a[3]).localeCompare(b[2] + b[3], "zh-Hant") || a[0].localeCompare(b[0]));
    if (!hits.length) { list.innerHTML = '<div class="ac-none">找不到符合的公司</div>'; list.hidden = false; return; }
    let html = "", group = "";
    for (const [code, name, market, industry] of hits) {
      const g = market + industry;
      if (g !== group) { html += `<div class="ac-group">${esc(g)}</div>`; group = g; }
      const i = code.startsWith(q) ? q.length : 0;
      html += `<div class="ac-item" data-code="${esc(code)}" data-name="${esc(name)}">` +
        `<span class="hl">${esc(code.slice(0, i))}</span>${esc(code.slice(i))} ${esc(name)}</div>`;
    }
    list.innerHTML = html;
    list.hidden = false;
  }

  function pick(el) {
    selected = { code: el.dataset.code, name: el.dataset.name };
    $("#lkCode").value = `${selected.code} ${selected.name}`;
    $("#lkList").hidden = true;
    chooseStock();
  }

  // 切換到「股票代號」單選（當月、近半年／近一年會自動查詢；指定年月區間要按「查詢」）
  function chooseStock() {
    const rd = $("#rdStock");
    if (!rd.checked) rd.checked = true;
    window.App.refresh();
  }

  // 選了個股或改了日期：
  //   當月、近半年／近一年 → 有股票代號就直接查詢
  //   指定年月區間 → 先清空表格，等使用者按「查詢」才連線
  function prepare() {
    cancel();
    setRecords([]);
    const code = selected?.code || ($("#lkCode").value.trim().match(/^[0-9A-Za-z]{4,6}/) || [""])[0];
    const auto = window.App.period() !== "range";
    if (code && auto) { run(); return; }
    if (code) msg("請按「查詢」開始抓取資料");
    else msg(auto ? "請輸入股票代號，從清單選取公司後會自動查詢" : "請輸入股票代號，從清單選取公司後按「查詢」");
  }

  // ── 查詢區間 ─────────────────────────────────────────────────────────
  function getRange() {
    const now = twNow();
    if (window.App.period() !== "range") {                // 當月，或含本月的近 6／12 個月
      const n = window.App.period() === "recent" ? window.App.recentCount() : 1;
      return { s: roc(new Date(now.getFullYear(), now.getMonth() - n + 1, 1)), e: roc(now) };
    }
    const f = $("#monthFrom").value, t = $("#monthTo").value;     // "2026-03"
    if (!f || !t) throw new Error("請選擇起訖年月");
    const [fy, fm] = f.split("-").map(Number), [ty, tm] = t.split("-").map(Number);
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    if (months < 1) throw new Error("起始年月不可晚於結束年月");
    if (months > MAX_MONTHS) throw new Error(`區間最長 ${MAX_MONTHS / 12} 年（${MAX_MONTHS} 個月），目前選了 ${months} 個月`);
    if (ty * 12 + tm > now.getFullYear() * 12 + now.getMonth() + 1) throw new Error("結束年月不可超過本月");
    if (fy < 2013) throw new Error("觀測站只提供 102 年（2013 年）以後的資料");
    const end = new Date(ty, tm, 0);                       // 當月最後一天
    return { s: roc(new Date(fy, fm - 1, 1)), e: roc(end > now ? now : end) };
  }

  // 查公告清單：觀測站一次最多查約 1 年，超過就分段（每段 12 個月）依序查再合併；任何一段失敗就算整個查詢失敗
  async function searchAll(code, range, alive) {
    const [sy, sm] = range.s.split("/").map(Number);
    const data = [];
    for (let i = 0; ; i += 12) {
      const s = roc(new Date(sy + 1911, sm - 1 + i, 1));
      if (s > range.e || !alive()) return data;
      if (i) await new Promise((r) => setTimeout(r, 400));   // 放慢速度，避免觀測站封鎖
      const segEnd = roc(new Date(sy + 1911, sm - 1 + i + 12, 0));
      const j = await workerGet(`/search?co=${encodeURIComponent(code)}&s=${s}&e=${segEnd < range.e ? segEnd : range.e}`);
      data.push(...(j.data || []));
    }
  }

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

  // ── 查詢 ─────────────────────────────────────────────────────────────
  function cancel() { runId++; window.InsiderChart.hide($("#chartBox")); window.App.hideStockNote(); }

  // 查詢：先跑表格（觀測站公告＋整理資料），完成後再畫「股價 vs 內部人買賣圖」
  let chartReq = null;
  async function run() {
    chartReq = null;
    await runTable();
    const req = chartReq;
    if (req && req.id === runId && window.App.scope() === "stock") {
      window.App.showStockNote(req.code, req.name);          // 備註放在圖的上方
      window.InsiderChart.show($("#chartBox"), req);
    }
  }

  async function runTable() {
    window.InsiderChart.hide($("#chartBox"));
    window.App.hideStockNote();
    const id = ++runId;                                    // 使用者換條件時，舊的查詢結果就丟掉
    const alive = () => id === runId && window.App.scope() === "stock";
    setRecords([]);
    if (!C.WORKER_URL) { msg("個股查詢尚未設定（Cloudflare Worker 網址還沒填入 config.js）", "err"); return; }
    const code = selected?.code || ($("#lkCode").value.trim().match(/^[0-9A-Za-z]{4,6}/) || [""])[0].toUpperCase();
    if (!code) { msg("請輸入股票代號，從清單選取公司後按「查詢」", "err"); $("#lkCode").focus(); return; }
    const co = (await loadCompanies()).find((c) => c[0] === code);
    if (!alive()) return;
    if (co && /金融/.test(co[3])) { msg(`${code} ${co[1]} 屬於金融保險業，不在分析範圍內`, "err"); return; }
    let range;
    try { range = getRange(); } catch (e) { msg(e.message, "err"); return; }
    // 圖的「迄」：當月、近半年／近一年 → 本月；指定區間 → 迄年月往後一年（超過本月時，圖表會自動改成本月）
    {
      const now = twNow(), cur = window.App.period() !== "range";
      const [ty, tm] = cur ? [now.getFullYear(), now.getMonth() + 1] : $("#monthTo").value.split("-").map(Number);
      chartReq = { id, code, name: co ? co[1] : "", market: co ? co[2] : "", endY: cur ? ty : ty + 1, endM: tm };
    }

    // 「大額淨賣出」信號要用的均價與已發行股數；沒有預先計算檔的公司就只有股數
    const forSignals = Promise.all([
      window.App.loadMarket(),
      fetch(`data/history/${encodeURIComponent(code)}.json`).then((r) => (r.ok ? r.json() : null))
        .then((h) => { if (h) Signals.addPrices(code, h.prices); }).catch(() => {}),
      window.InsiderChart.loadSignals(code),               // 過去各月的已發行股數；名單外公司的營收與跌幅
    ]);

    const results = [];
    let preview = [];                                      // 先顯示的已存月份
    try {
      msg(`查詢 ${code} ${co ? co[1] : ""} 在 ${range.s} ～ ${range.e} 的公告…`);
      // 問觀測站「有哪些公告」要 2～5 秒，所以同時先讀之前存過的結果（GitHub 私人倉庫＋這台裝置）
      const searching = searchAll(code, range, alive);
      searching.catch(() => {});
      const saved = await Store.loadLookup(code).catch(() => ({}));
      for (const r of Object.values(saved)) if (r) r.summary = InsiderParser.buySummary(r.summary);   // 以前存的可能還有 (5)
      await forSignals;
      if (!alive()) return;
      // 先把已存、而且公告日期落在查詢區間內的月份顯示出來，不必等觀測站回應
      preview = Object.values(saved)
        .filter((r) => r && r._ver === RULE_VER && r.announce_time && r.announce_time.slice(0, 9) >= range.s && r.announce_time.slice(0, 9) <= range.e)
        .map((r) => ({ ...r, _href: `detail.html?lk=${encodeURIComponent(r.id)}` }));
      if (preview.length) {
        preview.forEach((r) => safeSet(LK_KEY + r.id, JSON.stringify(r)));
        setRecords([...preview]);
        msg(`先顯示已存的 ${preview.length} 個月份，同時向觀測站確認有沒有新公告或更正…`);
      }
      const found = await searching;
      if (!alive()) return;
      const rows = found.filter((r) => (r.AN_NAME || "").includes("內部人持股異動"));
      if (!rows.length) { setRecords([]); msg(`${code} ${co ? co[1] : ""} 在這段期間沒有內部人持股異動公告`, "ok"); return; }

      // 同一資料月份只保留最新一筆公告
      const byMonth = new Map();
      for (const r of rows) {
        const m = (r.HYPERLINK || "").match(/year=(\d+)&month=(\d+)/);
        if (!m) continue;
        const a = {
          co_id: r.COMPANY_ID.trim(), co_name: r.COMPANY_NAME.trim(), market: r.TYPEK, industry: r.CODE_NAME || "",
          announce_time: `${r.CDATE} ${r.CTIME}`, subject: r.SUBJECT || "",
          data_year: +m[1], data_month: +m[2],
        };
        const k = `${a.data_year}${pad(a.data_month)}`;
        if (!byMonth.has(k) || byMonth.get(k).announce_time < a.announce_time) byMonth.set(k, a);
      }
      const todo = [...byMonth.values()].sort((a, b) => (a.announce_time < b.announce_time ? 1 : -1));
      if (!todo.length) { setRecords([]); msg(`${code} 在這段期間沒有內部人持股異動公告`, "ok"); return; }
      if (/金融/.test(todo[0].industry)) { chartReq = null; setRecords([]); msg(`${code} 屬於金融保險業，不在分析範圍內`, "err"); return; }

      let failed = 0, reused = 0;
      const fresh = [];                                       // 這次新抓的，最後一起存起來
      let saving = null;
      const show = (rec) => {
        safeSet(LK_KEY + rec.id, JSON.stringify(rec));
        results.push(rec);
        // 還沒輪到的已存月份先留在畫面上，表格才不會一下清空、一下又出現
        setRecords([...results, ...preview.filter((p) => !results.some((r) => r.id === p.id))]);
      };
      try {
        for (let i = 0; i < todo.length; i++) {
          const a = todo[i];
          const ym = `${a.data_year}${pad(a.data_month)}`;
          const old = saved[ym];
          // 已存過、公告時間相同、規則版本相同 → 直接用，不連觀測站
          if (old && old.announce_time === a.announce_time && old._ver === RULE_VER) {
            reused++; show({ ...old, ...a, id: old.id, _href: `detail.html?lk=${encodeURIComponent(old.id)}` });
            continue;
          }
          msg(`抓取明細 ${i + 1} / ${todo.length}：資料年月 ${ym}…`);
          try {
            const html = await workerGet(`/detail?co=${a.co_id}&y=${a.data_year}&m=${a.data_month}`);
            if (!alive()) return;
            const res = InsiderParser.analyze(html);
            const rid = `${a.co_id}-${ym}`;
            const rec = {
              id: rid, ...a, ...res, _ver: RULE_VER,
              src_url: `https://mopsov.twse.com.tw/mops/web/ajax_query6_1?encodeURIComponent=1&step=1&firstin=1&off=1&keyword4=&code1=&TYPEK2=&checkbtn=&queryName=co_id&inpuType=co_id&TYPEK=all&isnew=false&co_id=${a.co_id}&year=${a.data_year}&month=${pad(a.data_month)}`,
              _href: `detail.html?lk=${encodeURIComponent(rid)}`,
            };
            fresh.push(rec);
            show(rec);
          } catch (e) { if (!alive()) return; failed++; }
          await new Promise((r) => setTimeout(r, 700));      // 放慢速度，避免觀測站封鎖
          if (!alive()) return;
        }
        setRecords([...results]);                            // 最後只留觀測站確認過的月份
      } finally {
        // 就算中途換了條件，已經抓到的也存起來，下次不用重抓
        if (fresh.length) { saving = Store.saveLookup(code, todo[0].co_name, fresh); saving.catch(() => {}); }
      }
      const n = results.filter((r) => r.conditions.length).length;
      const src = reused ? `（${reused} 個月份沿用已存資料，${fresh.length} 個月份重新抓取）` : "";
      const head = `即時查詢完成：${code} ${todo[0].co_name} 共 ${results.length} 個月份，其中 ${n} 個月份符合條件${src}` +
        (failed ? `；${failed} 個月份查詢失敗，可按「查詢」再試一次` : "");
      msg(head + (saving ? "；儲存中…" : ""), failed ? "err" : "ok");
      if (saving) {
        let tail;
        try { tail = (await saving) ? "；已存到 GitHub，其他裝置也能沿用" : "；已存在這台裝置（設定 token 後可存到 GitHub，跨裝置沿用）"; }
        catch (e) { tail = `；存到 GitHub 失敗（${e.message}），先存在這台裝置`; }
        if (alive()) msg(head + tail, failed ? "err" : "ok");
      }
    } catch (e) {
      if (!alive()) return;
      if (preview.length && !results.length) msg(`無法向觀測站確認最新公告（${e.message}），目前顯示的是之前存過的 ${preview.length} 個月份`, "err");
      else msg(`查詢失敗：${e.message}`, "err");
    }
  }

  // ── 事件 ─────────────────────────────────────────────────────────────
  $("#lkCode").addEventListener("input", () => {
    if (!$("#rdStock").checked) {                          // 開始打字就切換到「股票代號」，先清空表格
      $("#rdStock").checked = true; $("#lkGo").hidden = false;
      cancel(); setRecords([]); msg("請從清單選取公司");
    }
    showList();
  });
  $("#lkCode").addEventListener("focus", showList);
  $("#lkCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = $("#lkList").querySelector(".ac-item");
      if (!$("#lkList").hidden && first && !selected) pick(first);   // Enter 只用來選清單，不會查詢
    }
    if (e.key === "Escape") $("#lkList").hidden = true;
  });
  // 輸入框右側的 X：只清掉輸入內容，畫面上的查詢結果不動
  $("#lkClear").addEventListener("mousedown", (e) => e.preventDefault());   // 游標留在輸入框
  $("#lkClear").addEventListener("click", () => {
    $("#lkCode").value = "";
    showList();                                            // 內容是空的：取消已選的公司並收起清單
    $("#lkCode").focus();
  });
  $("#lkList").addEventListener("mousedown", (e) => {
    const it = e.target.closest(".ac-item");
    if (it) { e.preventDefault(); pick(it); }
  });
  $("#lkCode").addEventListener("blur", () => setTimeout(() => ($("#lkList").hidden = true), 150));
  $("#lkGo").addEventListener("click", () => { $("#rdStock").checked = true; $("#lkGo").hidden = false; run(); });

  window.Lookup = { run, cancel, prepare };
})();

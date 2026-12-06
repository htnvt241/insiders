// 個股即時查詢：透過 Cloudflare Worker 到觀測站查詢單一個股（不限是否已抓取過）
(function () {
  const C = window.APP_CONFIG;
  const $ = (s) => document.querySelector(s);
  const { esc } = window.App;
  const LK_KEY = "insiders_lookup_";       // 查詢結果暫存在瀏覽器，供「網頁整理資料」頁讀取
  let companies = null, selected = null, results = [], busy = false;

  const pad = (n) => String(n).padStart(2, "0");
  const twNow = () => new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
  const roc = (d) => `${d.getFullYear() - 1911}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  function msg(text, cls = "") { const m = $("#lkMsg"); m.className = "msg " + cls; m.textContent = text; }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  // ── 股票代號提示清單 ──────────────────────────────────────────────────
  async function loadCompanies() {
    if (!companies) {
      try { companies = await (await fetch("data/companies.json?t=" + Date.now())).json(); }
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
  }

  // ── 查詢區間 ─────────────────────────────────────────────────────────
  function getRange() {
    const now = twNow();
    if (document.querySelector("input[name=lkPeriod]:checked").value === "current") {
      return { s: roc(new Date(now.getFullYear(), now.getMonth(), 1)), e: roc(now) };
    }
    const f = $("#lkFrom").value, t = $("#lkTo").value;     // "2026-03"
    if (!f || !t) throw new Error("請選擇起訖年月");
    const [fy, fm] = f.split("-").map(Number), [ty, tm] = t.split("-").map(Number);
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    if (months < 1) throw new Error("起始年月不可晚於結束年月");
    if (months > 12) throw new Error(`區間最長 12 個月（目前選了 ${months} 個月）`);
    if (ty * 12 + tm > now.getFullYear() * 12 + now.getMonth() + 1) throw new Error("結束年月不可超過本月");
    if (fy < 2013) throw new Error("觀測站只提供 102 年（2013 年）以後的資料");
    const end = new Date(ty, tm, 0);                       // 當月最後一天
    return { s: roc(new Date(fy, fm - 1, 1)), e: roc(end > now ? now : end) };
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
  async function go() {
    if (busy) return;
    if (!C.WORKER_URL) { msg("個股查詢尚未設定（Cloudflare Worker 網址還沒填入 config.js）", "err"); return; }
    let code = selected?.code || ($("#lkCode").value.trim().match(/^[0-9A-Za-z]{4,6}/) || [""])[0].toUpperCase();
    if (!code) { msg("請輸入股票代號", "err"); return; }
    const co = (await loadCompanies()).find((c) => c[0] === code);
    if (co && /金融/.test(co[3])) { msg(`${code} ${co[1]} 屬於金融保險業，不在分析範圍內`, "err"); return; }
    let range;
    try { range = getRange(); } catch (e) { msg(e.message, "err"); return; }

    busy = true; $("#lkGo").disabled = true; $("#lkExport").hidden = true;
    results = []; render();
    try {
      msg(`查詢 ${code} ${co ? co[1] : ""} 在 ${range.s} ～ ${range.e} 的公告…`);
      const j = await workerGet(`/search?co=${encodeURIComponent(code)}&s=${range.s}&e=${range.e}`);
      const rows = (j.data || []).filter((r) => (r.AN_NAME || "").includes("內部人持股異動"));
      if (!rows.length) { msg(`${code} 在這段期間沒有內部人持股異動公告`, "ok"); return; }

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
      if (/金融/.test(todo[0].industry)) { msg(`${code} 屬於金融保險業，不在分析範圍內`, "err"); return; }

      let failed = 0;
      for (let i = 0; i < todo.length; i++) {
        const a = todo[i];
        msg(`抓取明細 ${i + 1} / ${todo.length}：資料年月 ${a.data_year}${pad(a.data_month)}…`);
        try {
          const html = await workerGet(`/detail?co=${a.co_id}&y=${a.data_year}&m=${a.data_month}`);
          const res = InsiderParser.analyze(html);
          const id = `${a.co_id}-${a.data_year}${pad(a.data_month)}`;
          const rec = {
            id, ...a, ...res,
            src_url: `https://mopsov.twse.com.tw/mops/web/ajax_query6_1?encodeURIComponent=1&step=1&firstin=1&off=1&keyword4=&code1=&TYPEK2=&checkbtn=&queryName=co_id&inpuType=co_id&TYPEK=all&isnew=false&co_id=${a.co_id}&year=${a.data_year}&month=${pad(a.data_month)}`,
            _href: `detail.html?lk=${encodeURIComponent(id)}`,
          };
          safeSet(LK_KEY + id, JSON.stringify(rec));
          results.push(rec);
          render();
        } catch (e) { failed++; }
        await new Promise((r) => setTimeout(r, 700));      // 放慢速度，避免觀測站封鎖
      }
      const n = results.filter((r) => r.conditions.length).length;
      msg(`完成：共 ${results.length} 個月份，其中 ${n} 個月份符合條件` + (failed ? `；${failed} 個月份查詢失敗，可再查一次` : ""),
        failed ? "err" : "ok");
      $("#lkExport").hidden = !results.length;
    } catch (e) {
      msg(`查詢失敗：${e.message}`, "err");
    } finally {
      busy = false; $("#lkGo").disabled = false;
    }
  }

  function render() {
    $("#lkWrap").hidden = !results.length;
    $("#lkRows").innerHTML = results.map(window.App.rowHtml).join("");
  }

  // ── 事件 ─────────────────────────────────────────────────────────────
  $("#lkCode").addEventListener("input", showList);
  $("#lkCode").addEventListener("focus", showList);
  $("#lkCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = $("#lkList").querySelector(".ac-item");
      if (!$("#lkList").hidden && first && !selected) pick(first);
      else go();
    }
    if (e.key === "Escape") $("#lkList").hidden = true;
  });
  $("#lkList").addEventListener("mousedown", (e) => {
    const it = e.target.closest(".ac-item");
    if (it) { e.preventDefault(); pick(it); }
  });
  $("#lkCode").addEventListener("blur", () => setTimeout(() => ($("#lkList").hidden = true), 150));
  document.querySelectorAll("input[name=lkPeriod]").forEach((el) => el.addEventListener("change", () => {
    $("#lkRangeBox").hidden = document.querySelector("input[name=lkPeriod]:checked").value !== "range";
  }));
  // 預設區間：最近 12 個月
  const now = twNow(), from = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  $("#lkFrom").value = `${from.getFullYear()}-${pad(from.getMonth() + 1)}`;
  $("#lkTo").value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  $("#lkGo").addEventListener("click", go);
  $("#lkExport").addEventListener("click", () => {
    const r = results[0];
    window.App.exportRows(results, `個股查詢_${r.co_id}${r.co_name}_${window.ExcelExport.stamp()}.xlsx`, "個股查詢");
  });

  window.Lookup = { render };
})();

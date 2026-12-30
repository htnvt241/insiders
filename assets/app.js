(function () {
  const C = window.APP_CONFIG;
  const $ = (s) => document.querySelector(s);
  const fmt = (n) => (n == null ? "" : Number(n).toLocaleString("en-US"));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    status: {}, monthCache: {}, signalCache: {}, records: [], undecided: [], bullUndecided: [],
    notes: Store.cached(C.NOTES_FILE), viewed: Store.cached(C.VIEWED_FILE),
    sortKey: "announce_time", sortDir: -1,
  };

  function currentMonthKey() {
    const d = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000); // 台灣時間
    return `${d.getFullYear() - 1911}${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  const monthLabel = (k) => `${k.slice(0, 3)}年${k.slice(3)}月`;
  // 民國月份代碼（11509）與網頁月份欄位（2026-09）互換
  const keyToYm = (k) => `${+k.slice(0, 3) + 1911}-${k.slice(3)}`;
  const ymToKey = (v) => `${+v.slice(0, 4) - 1911}${v.slice(5, 7)}`;
  const scope = () => document.querySelector("input[name=market]:checked").value;   // ""/上市/上櫃/stock

  async function getJSON(url) {
    const res = await fetch(url + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    return res.json();
  }
  // 資料版本＝爬蟲最後更新時間。版本沒變，瀏覽器就沿用之前下載過的月份資料，不必每次重抓
  const dataVer = () => (state.status && state.status.run_time) || "";
  async function getCachedJSON(url) {
    const v = dataVer();
    if (!v) return getJSON(url);                                  // 讀不到版本時，照舊每次重抓
    const res = await fetch(`${url}?v=${encodeURIComponent(v)}`);
    if (!res.ok) throw new Error(res.status);
    return res.json();
  }
  async function loadMonth(k) {
    if (!state.monthCache[k]) {
      try { state.monthCache[k] = await getCachedJSON(`data/records/${k}.json`); }
      catch (e) { state.monthCache[k] = []; }
    }
    return state.monthCache[k];
  }
  // 不符合條件01～04、但有多空信號的公司（crawler/signal_only.py）；和符合條件的分開存，讀不到時總表照常顯示
  async function loadSignalOnly(k) {
    if (!state.signalCache[k]) {
      try { state.signalCache[k] = await getCachedJSON(`data/signal_only/${k}.json`); }
      catch (e) { return { records: [], undecided: [], bull_undecided: [] }; }
    }
    return state.signalCache[k];
  }

  // 信號要用、但申報表沒有的資料；讀不到時其他信號照常顯示
  // market.json：當月均價與已發行股數（大額淨賣出）；bull.json：月營收與股價跌幅（兩個和營收有關的多方信號）
  let marketLoading = null;
  function loadMarket() {
    if (!marketLoading) {
      const get = (url, set) => getCachedJSON(url).then(set);
      marketLoading = Promise.allSettled([
        get("data/market.json", Signals.setMarket), get("data/bull.json", Signals.setBull),
      ]).then((res) => { if (res.some((x) => x.status === "rejected")) marketLoading = null; });                   // 失敗的話下次再試
    }
    return marketLoading;
  }

  // ── 篩選與排序 ───────────────────────────────────────────────────────
  const period = () => document.querySelector("input[name=period]:checked").value;   // current/recent/range
  // 近半年＝含本月共 6 個月、近一年＝含本月共 12 個月；回傳第一個月的代碼
  const recentCount = () => +$("#recentMonths").value || 6;
  function recentStartKey() {
    const cur = currentMonthKey();
    const n = +cur.slice(0, 3) * 12 + +cur.slice(3) - recentCount();   // 從 0 起算的月份序號
    return `${Math.floor(n / 12)}${String((n % 12) + 1).padStart(2, "0")}`;
  }
  function selectedMonths() {
    if (period() === "current") return [currentMonthKey()];
    if (period() === "recent") return (state.status.months || []).filter((m) => m >= recentStartKey() && m <= currentMonthKey());
    if (!$("#monthFrom").value || !$("#monthTo").value) return [];
    let a = ymToKey($("#monthFrom").value), b = ymToKey($("#monthTo").value);
    if (a > b) [a, b] = [b, a];
    return (state.status.months || []).filter((m) => m >= a && m <= b);
  }

  let refreshId = 0;
  async function refresh() {
    const id = ++refreshId;
    $("#lkGo").hidden = scope() !== "stock";
    if (scope() === "stock") { window.Lookup.prepare(); return; }   // 指定個股：等按「查詢」才連線
    window.Lookup.cancel();
    setMsg("");
    const months = selectedMonths();
    // 總表還沒有那麼久以前的資料時講清楚，避免以為已經是完整的半年或一年
    const first = [...(state.status.months || [])].sort()[0];
    if (period() === "recent" && first && first > recentStartKey()) {
      setMsg(`總表的資料從 ${monthLabel(first)}公告開始，目前還不滿${recentCount() === 12 ? "一年" : "半年"}`);
    }
    const [lists, extras] = await Promise.all([
      Promise.all(months.map(loadMonth)), Promise.all(months.map(loadSignalOnly)), loadMarket()]);
    if (id !== refreshId || scope() === "stock") return;          // 使用者已經換了條件
    const market = scope();
    const listed = lists.flat(), ids = new Set(listed.map((r) => r.id));
    state.records = [...listed, ...extras.flatMap((x) => x.records).filter((r) => !ids.has(r.id))]
      .filter((r) => !market || r.market === market);
    state.undecided = extras.flatMap((x) => x.undecided);
    state.bullUndecided = extras.flatMap((x) => x.bull_undecided || []);
    render();
  }

  // 個股查詢把結果交給總表顯示
  function setRecords(list) { state.records = list; state.undecided = []; state.bullUndecided = []; render(); }
  function setMsg(text, cls = "") {
    const m = $("#lkMsg"); m.hidden = !text; m.className = "msg " + cls; m.textContent = text;
  }

  function sortValue(r, key) {
    if (key === "n1" || key === "n3" || key === "n5") return Signals.companyNet(r)[key.slice(1)];
    if (key === "signal") return Signals.score(r);
    return r[key] ?? "";
  }

  function render() {
    const { sortKey, sortDir } = state;
    const rows = [...state.records].sort((a, b) => {
      const x = sortValue(a, sortKey), y = sortValue(b, sortKey);
      return (x > y ? 1 : x < y ? -1 : 0) * sortDir;
    });
    document.querySelectorAll("th[data-sort]").forEach((th) => {
      th.querySelector(".arrow")?.remove();
      if (th.dataset.sort === sortKey) th.insertAdjacentHTML("beforeend", `<span class="arrow"> ${sortDir > 0 ? "▲" : "▼"}</span>`);
    });
    state.visible = rows;
    $("#rows").innerHTML = rows.map(rowHtml).join("");
    const stock = scope() === "stock";
    $("#empty").hidden = rows.length > 0 || stock;
    if (stock) {
      const n = rows.filter((r) => r.conditions && r.conditions.length).length;
      $("#count").textContent = rows.length ? `共 ${rows.length} 個月份（符合條件 ${n} 個）` : "";
    } else {
      const nSii = rows.filter((r) => r.market === "上市").length;
      const nOnly = rows.filter((r) => !(r.conditions && r.conditions.length)).length;   // 不符合條件01～04，因為有信號才列出
      $("#count").textContent = `共 ${rows.length} 家（上市 ${nSii}、上櫃 ${rows.length - nSii}）` +
        (nOnly ? `，其中 ${nOnly} 家只有信號` : "");
    }
    const unsure = [...rows.filter((r) => Signals.undecided(r)).map((r) => `${r.co_id} ${r.co_name}`), ...state.undecided];
    if (unsure.length) {
      $("#count").textContent += `；${unsure.length} 筆缺當月均價或已發行股數，無法判斷「大額淨賣出」`;
    }
    const bullUnsure = [...rows.filter((r) => Signals.bullUndecided(r)).map((r) => `${r.co_id} ${r.co_name}`), ...state.bullUndecided];
    if (bullUnsure.length) $("#count").textContent += `；${bullUnsure.length} 筆的月營收還沒公布或缺股價，還無法判斷和營收有關的多方信號`;
    $("#count").title = [unsure.length ? `大額淨賣出：${unsure.join("、")}` : "", bullUnsure.length ? `營收多方信號：${bullUnsure.join("、")}` : ""].filter(Boolean).join("\n");
    syncStockNote();
  }

  function tidyHref(r) {
    if (r._href) return r._href;
    const month = r.announce_time.slice(0, 3) + r.announce_time.slice(4, 6);
    return `detail.html?m=${month}&id=${encodeURIComponent(r.id)}&v=${encodeURIComponent(dataVer())}`;
  }

  function numCell(v) {
    return `<td class="num${v < 0 ? " neg" : ""}">${fmt(v)}</td>`;
  }

  // 多空信號標籤（規則在 assets/signals.js）
  function signalChips(r) {
    return Signals.evaluate(r).map((x) =>
      `<span class="sig ${x.side}-${x.strength}" title="${x.side === "bull" ? "多方" : "空方"}・${x.strength === "strong" ? "強" : "弱"}：${esc(x.why)}">${esc(x.name)}</span>`).join("");
  }

  // 重點摘要只在「、」後面換行，不會把「董/總(1,5)」這種項目從中間切開
  function summaryHtml(s) {
    return String(s ?? "").split("、").map((p) => `<span class="nw">${esc(p)}</span>`).join("、<wbr>");
  }

  // 財報圖表（6 張圖）：連到價值線報告站，圖示和「財報公告追蹤」網站相同。
  // 網址的 view、t 兩個參數由 value-line-report 的 docs/財報圖表-規格.md 規定；沒有資料的股票由那邊顯示說明
  const FIN_URL = "https://htnvt241.github.io/value-line-report/?view=fin&t=";
  function finLink(r) {
    return `<a class="fin" href="${esc(FIN_URL + encodeURIComponent(r.co_id))}" target="_blank" rel="noopener"
          title="看財報圖表（6 張圖，開新分頁）" aria-label="${esc(r.co_name || r.co_id)}的財報圖表"><svg width="32" height="16" viewBox="0 0 32 16"
          fill="currentColor" aria-hidden="true"><rect x="2" y="9" width="7.5" height="6" rx=".8"/><rect x="12.25" y="5" width="7.5" height="10" rx=".8"/><rect x="22.5" y="1" width="7.5" height="14" rx=".8"/></svg></a>`;
  }

  function rowHtml(r) {
    const [d, t] = r.announce_time.split(" ");
    const note = state.notes[r.co_id];
    const viewed = !!state.viewed[r.id];
    const net = Signals.companyNet(r);
    return `<tr class="${(r.conditions && r.conditions.length) || Signals.evaluate(r).length ? "" : "dim"}">
      <td class="subject">${esc(r.subject)}</td>
      <td class="time">${esc(d)}<br>${esc(t)}</td>
      <td class="c">${esc(r.co_id)}</td>
      <td>${esc(r.co_name)}</td>
      <td class="signals">${signalChips(r)}</td>
      <td class="c">${esc(r.market)}</td>
      <td class="summary">${summaryHtml(r.summary)}</td>
      ${numCell(net["1"])}${numCell(net["3"])}${numCell(net["5"])}
      <td class="note-cell"><button type="button" class="note-btn${note ? " has" : ""}"
          data-co="${esc(r.co_id)}" data-name="${esc(r.co_name)}" title="">${note ? "📝" : "＋"}</button></td>
      <td class="c"><a class="tidy${viewed ? " viewed" : ""}" data-id="${esc(r.id)}"
          href="${esc(tidyHref(r))}" target="_blank" rel="noopener">整理資料</a></td>
      <td class="c"><a href="${esc(r.src_url)}" target="_blank" rel="noopener">觀測站</a></td>
      <td class="fin-cell">${finLink(r)}</td>
    </tr>`;
  }

  // ── 匯出 Excel（目前畫面上篩選、排序後的資料） ─────────────────────
  function exportRows(list, filename, sheetName) {
    if (!window.XLSX) { alert("Excel 元件載入失敗，請重新整理頁面再試"); return; }
    const base = location.href.replace(/[^/]*$/, "").replace(/#.*$/, "");
    const head = ["公告主旨", "公告日期時間", "公司代號", "公司簡稱", "上市櫃", "市場產業別", "觸發條件", "多空信號", "重點摘要",
      "自有股數(集中)增加", "私募股數增加", "設定質權股數增加", "備註", "網頁整理資料", "觀測站原始資料連結"];
    const rows = [head], links = [];
    list.forEach((r, i) => {
      const net = Signals.companyNet(r);
      rows.push([r.subject, r.announce_time, r.co_id, r.co_name, r.market, r.industry,
        (r.conditions || []).join("、") || (Signals.evaluate(r).length ? "只有信號" : "不符合"),
        Signals.evaluate(r).map((x) => x.name).join("、"), r.summary, net["1"], net["3"], net["5"],
        state.notes[r.co_id]?.text || "", r._href ? "（個股查詢結果，請在網站上查看）" : "整理資料", "觀測站"]);
      if (!r._href) links.push([i + 1, 13, base + tidyHref(r)]);
      links.push([i + 1, 14, r.src_url]);
    });
    ExcelExport.download(filename, [{
      name: sheetName, rows, links,
      widths: [30, 19, 8, 12, 7, 16, 18, 16, 16, 16, 12, 16, 30, 12, 12],
    }]);
  }

  function exportExcel() {
    const list = state.visible || [];
    if (scope() === "stock") {
      if (!list.length) { alert("目前沒有資料可以匯出"); return; }
      exportRows(list, `個股查詢_${list[0].co_id}${list[0].co_name}_${ExcelExport.stamp()}.xlsx`, "個股查詢");
      return;
    }
    const range = period() === "current" ? currentMonthKey()
      : period() === "recent" ? `${recentStartKey()}-${currentMonthKey()}`
      : `${ymToKey($("#monthFrom").value)}-${ymToKey($("#monthTo").value)}`;
    exportRows(list, `內部人持股異動_${range}_${ExcelExport.stamp()}.xlsx`, "符合條件總表");
  }

  // ── 備註：滑鼠移過顯示、點擊編輯 ─────────────────────────────────────
  let pop;
  function showPop(btn) {
    const n = state.notes[btn.dataset.co];
    if (!n) return;
    pop = document.createElement("div");
    pop.className = "note-pop";
    const when = n.updated ? new Date(n.updated).toLocaleString("zh-TW", { hour12: false }) : "";
    pop.innerHTML = `${esc(n.text)}<div class="meta">${esc(btn.dataset.co)} ${esc(n.name || "")}${when ? "・" + esc(when) : ""}</div>`;
    document.body.appendChild(pop);
    const r = btn.getBoundingClientRect();
    let left = r.left - pop.offsetWidth - 8;
    if (left < 8) left = r.right + 8;
    let top = Math.min(r.top, window.innerHeight - pop.offsetHeight - 8);
    pop.style.left = left + "px"; pop.style.top = Math.max(8, top) + "px";
  }
  function hidePop() { pop?.remove(); pop = null; }

  // 自動儲存：停止打字 1 秒後存檔；關閉視窗時立刻存檔
  let editing = null;       // { co, name, saved: 已存進 GitHub 的內容 }
  let saveTimer = null;
  let saveChain = Promise.resolve();
  let pendingSaves = 0;

  function setNoteMsg(text, cls = "") { const m = $("#noteMsg"); m.className = "msg " + cls; m.textContent = text; }

  function openNote(btn) {
    hidePop();
    if (!Store.hasToken()) { openSettings("請先設定 GitHub token，才能編輯備註。"); return; }
    const text = state.notes[btn.dataset.co]?.text || "";
    editing = { co: btn.dataset.co, name: btn.dataset.name, saved: text };
    $("#noteTitle").textContent = `備註：${editing.co} ${editing.name}`;
    $("#noteText").value = text;
    setNoteMsg("");
    $("#dlgNote").showModal();
    $("#noteText").focus();
  }

  function queueSave() {
    if (!editing) return saveChain;
    const target = editing;
    const text = $("#noteText").value;
    clearTimeout(saveTimer);
    if (text === target.saved) return saveChain;
    pendingSaves++;
    setNoteMsg("儲存中…");
    saveChain = saveChain.then(async () => {
      if (text === target.saved) return;
      try {
        state.notes = await Store.saveNote(target.co, target.name, text);
        target.saved = text;
        if (editing === target) setNoteMsg(text.trim() ? "已自動儲存 ✓" : "已刪除備註 ✓", "ok");
        render();
      } catch (e) {
        if (editing === target) setNoteMsg(`${e.message}，請稍後再試（內容還在視窗裡）`, "err");
      }
    }).finally(() => { pendingSaves--; });
    return saveChain;
  }

  async function closeNote() {
    const target = editing;
    await queueSave();
    // 存檔失敗時不關閉視窗，避免內容遺失
    if (target && $("#noteText").value !== target.saved) return;
    editing = null;
    $("#dlgNote").close();
  }

  // ── 個股查詢：圖上方的備註框（和網頁整理資料頁一樣，直接顯示、可以編輯、自動儲存）──
  let stockNote = null;     // { co, name, saved, timer }
  let stockSaving = 0;
  function setStockState(t, cls = "") { const s = $("#stockNoteState"); s.className = "note-state " + cls; s.textContent = t; }

  function showStockNote(co, name) {
    hideStockNote();
    const area = $("#stockNoteArea");
    stockNote = { co, name, saved: state.notes[co]?.text || "", timer: null };
    area.value = stockNote.saved;
    area.readOnly = !Store.hasToken();
    area.placeholder = Store.hasToken() ? "在這裡輸入備註…（打字會自動儲存）"
      : "這台裝置還沒設定 GitHub token，無法編輯備註（請按右上角「⚙ 設定」）";
    setStockState("");
    $("#stockNoteBox").hidden = false;
  }

  function hideStockNote() {
    if (stockNote) saveStockNote();          // 換條件前，先把還沒存的內容存起來
    stockNote = null;
    $("#stockNoteBox").hidden = true;
  }

  function saveStockNote() {
    const target = stockNote;
    if (!target) return saveChain;
    clearTimeout(target.timer);
    const text = $("#stockNoteArea").value;
    if (text === target.saved) return saveChain;
    stockSaving++; setStockState("儲存中…");
    saveChain = saveChain.then(async () => {
      if (text === target.saved) return;
      try {
        state.notes = await Store.saveNote(target.co, target.name, text);
        target.saved = text;
        if (stockNote === target && $("#stockNoteArea").value === text)
          setStockState(text.trim() ? "已自動儲存 ✓" : "已刪除備註 ✓", "ok");
        render();                             // 更新表格裡的備註圖示
      } catch (e) {
        if (stockNote === target) setStockState("儲存失敗，請稍後再試", "err");
      }
    }).finally(() => { stockSaving--; });
    return saveChain;
  }

  // 其他地方（表格的備註視窗、從 GitHub 同步）改了備註時，更新框裡的內容（使用者正在打字就不動）
  function syncStockNote() {
    if (!stockNote) return;
    const area = $("#stockNoteArea");
    if (area.readOnly && Store.hasToken()) { area.readOnly = false; area.placeholder = "在這裡輸入備註…（打字會自動儲存）"; }
    const t = state.notes[stockNote.co]?.text || "";
    if (area.value === stockNote.saved && t !== stockNote.saved) { area.value = t; stockNote.saved = t; }
  }

  function noteUnsaved() {
    return pendingSaves > 0 || stockSaving > 0 || (editing && $("#noteText").value !== editing.saved)
      || (stockNote && $("#stockNoteArea").value !== stockNote.saved);
  }

  // ── 設定 token ───────────────────────────────────────────────────────
  function openSettings(message) {
    $("#tokenInput").value = "";
    const m = $("#tokenMsg");
    m.className = "msg" + (message ? " err" : "");
    m.textContent = message || (Store.hasToken() ? "這台裝置已設定 token。" : "");
    $("#dlgSettings").showModal();
  }

  async function syncFromGitHub() {
    $("#tokenBanner").hidden = Store.hasToken();
    if (!Store.hasToken()) return;
    $("#syncState").textContent = "同步中…";
    try {
      const [notes, viewed] = await Promise.all([Store.load(C.NOTES_FILE), Store.load(C.VIEWED_FILE)]);
      state.notes = notes; state.viewed = viewed;
      $("#syncState").textContent = "";
      render();
    } catch (e) { $("#syncState").textContent = "⚠ 備註同步失敗"; }
  }

  // ── 進度頁 ───────────────────────────────────────────────────────────
  async function renderStatus() {
    const s = state.status, cur = currentMonthKey();
    const recs = await loadMonth(cur);
    const nSii = recs.filter((r) => r.market === "上市").length;
    $("#s-run").textContent = s.run_time || "—";
    $("#s-sii").textContent = s.sii_last_time || "—";
    $("#s-otc").textContent = s.otc_last_time || "—";
    $("#s-nsii").textContent = nSii;
    $("#s-notc").textContent = recs.length - nSii;
    $("#s-nall").textContent = recs.length;
    $("#s-month").textContent = monthLabel(cur);
  }

  // ── 事件 ─────────────────────────────────────────────────────────────
  function bind() {
    document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
      $("#tab-table").hidden = b.dataset.tab !== "table";
      $("#tab-status").hidden = b.dataset.tab !== "status";
      if (b.dataset.tab === "status") renderStatus();
    }));
    document.querySelectorAll("input[name=period]").forEach((el) => el.addEventListener("change", () => {
      $("#rangeBox").hidden = el.value !== "range" || !el.checked;
      // 點圓鈕＝近半年；改選其他日期時，選單回到提示文字，之後選哪一項都會觸發查詢
      $("#recentMonths").value = el.value === "recent" ? String(recentCount()) : "";
      refresh();
    }));
    $("#recentMonths").addEventListener("change", () => {
      $("#rdRecent").checked = true;
      $("#rangeBox").hidden = true;
      refresh();
    });
    document.querySelectorAll("input[name=market]").forEach((el) => el.addEventListener("change", refresh));
    $("#monthFrom").addEventListener("change", refresh);
    $("#monthTo").addEventListener("change", refresh);

    document.querySelectorAll("th[data-sort]").forEach((th) => th.addEventListener("click", () => {
      const k = th.dataset.sort;
      state.sortDir = state.sortKey === k ? -state.sortDir : (k === "co_id" || k === "co_name" ? 1 : -1);
      state.sortKey = k;
      render();
    }));

    // 備註與已讀
    for (const tbody of [$("#rows")]) {
    tbody.addEventListener("mouseover", (e) => {
      const b = e.target.closest(".note-btn");
      if (b && !pop) showPop(b);
    });
    tbody.addEventListener("mouseout", (e) => {
      if (e.target.closest(".note-btn")) hidePop();
    });
    tbody.addEventListener("click", (e) => {
      const b = e.target.closest(".note-btn");
      if (b) { openNote(b); return; }
      const a = e.target.closest("a.tidy");
      if (a && !a.classList.contains("viewed")) {
        a.classList.add("viewed");
        state.viewed[a.dataset.id] = new Date().toISOString(); // 實際儲存由「網頁整理資料」頁負責
      }
    });
    }

    $("#noteText").addEventListener("input", () => {
      clearTimeout(saveTimer);
      setNoteMsg("編輯中…");
      saveTimer = setTimeout(queueSave, 1000);
    });
    $("#noteDelete").addEventListener("click", () => {
      if (confirm("確定刪除這則備註？")) { $("#noteText").value = ""; closeNote(); }
    });
    $("#noteClose").addEventListener("click", closeNote);
    $("#stockNoteArea").addEventListener("input", () => {
      if (!stockNote) return;
      clearTimeout(stockNote.timer);
      setStockState("編輯中…");
      stockNote.timer = setTimeout(saveStockNote, 1000);
    });
    $("#stockNoteArea").addEventListener("blur", saveStockNote);
    $("#dlgNote").addEventListener("cancel", (e) => { e.preventDefault(); closeNote(); });   // Esc 鍵
    $("#dlgNote").addEventListener("click", (e) => { if (e.target === $("#dlgNote")) closeNote(); }); // 點視窗外
    window.addEventListener("beforeunload", (e) => {
      if (noteUnsaved()) { queueSave(); saveStockNote(); e.preventDefault(); e.returnValue = ""; }
    });

    $("#btnExport").addEventListener("click", exportExcel);
    $("#btnSettings").addEventListener("click", () => openSettings());
    $("#tokenCancel").addEventListener("click", () => $("#dlgSettings").close());
    $("#tokenClear").addEventListener("click", () => {
      Store.setToken(""); $("#tokenMsg").className = "msg ok"; $("#tokenMsg").textContent = "已清除這台裝置的 token。";
      $("#tokenBanner").hidden = false;
    });
    $("#tokenSave").addEventListener("click", async () => {
      const v = $("#tokenInput").value.trim(), m = $("#tokenMsg");
      if (!v) { m.className = "msg err"; m.textContent = "請貼上 token"; return; }
      Store.setToken(v);
      m.className = "msg"; m.textContent = "測試中…";
      const err = await Store.testToken();
      if (err) { m.className = "msg err"; m.textContent = err; return; }
      m.className = "msg ok"; m.textContent = "設定成功！";
      syncFromGitHub();
    });
    // 從「網頁整理資料」頁回來時，重新讀取已讀標記
    window.addEventListener("focus", () => {
      if (Store.hasToken()) syncFromGitHub();
      else { state.viewed = Store.cached(C.VIEWED_FILE); render(); }
    });
  }

  window.App = { rowHtml, exportRows, esc, fmt, setRecords, setMsg, refresh, scope, period, recentCount, loadMarket, showStockNote, hideStockNote };

  async function init() {
    bind();
    try { state.status = await getJSON("data/status.json"); } catch (e) { state.status = {}; }
    // 區間預設：最早有資料的月份 ～ 本月（月份欄位最早 2013-01、最晚本月）
    const months = state.status.months || [], cur = currentMonthKey();
    for (const el of [$("#monthFrom"), $("#monthTo")]) { el.min = "2013-01"; el.max = keyToYm(cur); }
    $("#monthFrom").value = keyToYm(months.length ? months[months.length - 1] : cur);
    $("#monthTo").value = keyToYm(cur);
    await refresh();
    syncFromGitHub();
  }
  init();
})();

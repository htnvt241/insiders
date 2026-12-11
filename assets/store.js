// 備註與已讀標記：存放在私人 GitHub 倉庫（透過 GitHub API 讀寫）
// 每台裝置第一次使用時，要在「設定」貼上 GitHub token，存在這台裝置的瀏覽器裡。
(function () {
  const C = window.APP_CONFIG;
  const TOKEN_KEY = "insiders_github_token";
  const CACHE_KEY = "insiders_cache_";

  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function safeDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  const b64encode = (str) => {
    const bytes = new TextEncoder().encode(str);
    let bin = ""; bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return btoa(bin);
  };
  const b64decode = (b64) => {
    const bin = atob(b64.replace(/\n/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  };

  function api(path, opts = {}) {
    const token = safeGet(TOKEN_KEY);
    return fetch(`https://api.github.com/repos/${C.NOTES_OWNER}/${C.NOTES_REPO}/contents/${path}`, {
      ...opts,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(opts.headers || {}),
      },
      cache: "no-store",
    });
  }

  async function readFile(path) {
    const res = await api(path);
    if (res.status === 404) return { data: {}, sha: null };
    if (!res.ok) throw new Error(`讀取失敗（${res.status}）`);
    const j = await res.json();
    return { data: JSON.parse(b64decode(j.content) || "{}"), sha: j.sha };
  }

  // 讀取最新內容 → 套用修改 → 寫回；若同時有其他裝置寫入（409）就重試
  async function updateFile(path, mutate, message) {
    if (!safeGet(TOKEN_KEY)) {
      // 沒有 token：只存在這台裝置（不會同步到其他裝置）
      const data = window.Store.cached(path);
      mutate(data);
      safeSet(CACHE_KEY + path, JSON.stringify(data));
      return data;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, sha } = await readFile(path);
      mutate(data);
      const body = { message, content: b64encode(JSON.stringify(data, null, 1)) };
      if (sha) body.sha = sha;
      const res = await api(path, { method: "PUT", body: JSON.stringify(body) });
      if (res.ok) { safeSet(CACHE_KEY + path, JSON.stringify(data)); return data; }
      if (res.status !== 409 && res.status !== 422) throw new Error(`儲存失敗（${res.status}）`);
    }
    throw new Error("儲存失敗（多次衝突）");
  }

  window.Store = {
    hasToken: () => !!safeGet(TOKEN_KEY),
    setToken: (t) => (t ? safeSet(TOKEN_KEY, t.trim()) : safeDel(TOKEN_KEY)),

    // 測試 token 是否能讀寫私人倉庫
    async testToken() {
      const res = await fetch(`https://api.github.com/repos/${C.NOTES_OWNER}/${C.NOTES_REPO}`, {
        headers: { Authorization: `Bearer ${safeGet(TOKEN_KEY)}`, Accept: "application/vnd.github+json" },
      });
      if (!res.ok) return `無法連到私人倉庫（${res.status}）`;
      const j = await res.json();
      if (!j.permissions || !j.permissions.push) return "這組 token 沒有寫入權限";
      return "";
    },

    cached(path) {
      try { return JSON.parse(safeGet(CACHE_KEY + path) || "{}"); } catch (e) { return {}; }
    },

    async load(path) {
      if (!this.hasToken()) return this.cached(path);
      const { data } = await readFile(path);
      safeSet(CACHE_KEY + path, JSON.stringify(data));
      return data;
    },

    async saveNote(coId, coName, text) {
      return updateFile(C.NOTES_FILE, (d) => {
        if (text.trim()) d[coId] = { text, name: coName, updated: new Date().toISOString() };
        else delete d[coId];
      }, `備註 ${coId} ${coName}`);
    },

    async markViewed(recordId) {
      return updateFile(C.VIEWED_FILE, (d) => { d[recordId] = new Date().toISOString(); },
        `已讀 ${recordId}`);
    },

    async unmarkViewed(recordId) {
      return updateFile(C.VIEWED_FILE, (d) => { delete d[recordId]; }, `取消已讀 ${recordId}`);
    },

    // ── 個股查詢結果：每家公司一個檔案 lookup/代號.json，內容 { "11508": 整理好的資料, ... } ──
    lookupPath: (coId) => `lookup/${coId}.json`,

    // 讀取：GitHub 上的資料為主，再補上這台裝置瀏覽器裡的（例如上次存 GitHub 失敗的）
    async loadLookup(coId) {
      const path = this.lookupPath(coId);
      const local = this.cached(path);
      if (!this.hasToken()) return local;
      try {
        const { data } = await readFile(path);
        for (const [k, v] of Object.entries(local)) {
          if (!data[k] || (data[k].announce_time || "") < (v.announce_time || "")) data[k] = v;
        }
        safeSet(CACHE_KEY + path, JSON.stringify(data));
        return data;
      } catch (e) { return local; }
    },

    // 儲存：先存在這台裝置，再寫進 GitHub（沒有 token 就只存在這台裝置）
    async saveLookup(coId, coName, recs) {
      const path = this.lookupPath(coId);
      const put = (d) => { for (const r of recs) d[`${r.data_year}${String(r.data_month).padStart(2, "0")}`] = r; };
      const local = this.cached(path); put(local);
      safeSet(CACHE_KEY + path, JSON.stringify(local));
      if (!this.hasToken()) return false;
      await updateFile(path, put, `個股查詢 ${coId} ${coName}`);
      return true;
    },

    // ── 股價 vs 內部人買賣圖用的月股價：price/代號.json，內容 { "202511": { close, avg }, ... } ──
    pricePath: (coId) => `price/${coId}.json`,

    async loadPrices(coId) {
      const path = this.pricePath(coId);
      const local = this.cached(path);
      if (!this.hasToken()) return local;
      try {
        const { data } = await readFile(path);
        const merged = { ...data, ...local };
        safeSet(CACHE_KEY + path, JSON.stringify(merged));
        return merged;
      } catch (e) { return local; }
    },

    // 只存已經結束的月份（股價不會再變）
    async savePrices(coId, coName, prices) {
      const path = this.pricePath(coId);
      const put = (d) => Object.assign(d, prices);
      const local = this.cached(path); put(local);
      safeSet(CACHE_KEY + path, JSON.stringify(local));
      if (!this.hasToken()) return false;
      await updateFile(path, put, `月股價 ${coId} ${coName}`);
      return true;
    },
  };
})();

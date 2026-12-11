/**
 * Cloudflare Worker：替網站向公開資訊觀測站查詢單一個股的內部人持股異動
 * （瀏覽器的安全限制不允許網頁直接連到觀測站，所以由這個 Worker 代為查詢）
 *
 * 只開放三種查詢，避免被拿去當成任意網站的代理：
 *   GET /search?co=2330&s=115/01/01&e=115/12/31   → 該公司在公告日期區間內的「內部人持股異動」公告清單（JSON）
 *   GET /detail?co=2330&y=115&m=11                → 該公司某資料年月的明細頁（HTML）
 *   GET /otcprice?co=8299&y=2025&m=11             → 上櫃股票某個月的每日行情（櫃買中心，JSON）
 */

// 允許呼叫這個 Worker 的網站
const ALLOWED_ORIGINS = ["https://htnvt241.github.io", "http://localhost:8765"];
const MOPS = "https://mopsov.twse.com.tw";
const TPEX = "https://www.tpex.org.tw";
const UA = "Mozilla/5.0";

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "GET") return reply("只支援 GET", 405, cors);
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return reply("不允許的來源", 403, cors);

    const url = new URL(request.url);
    const co = url.searchParams.get("co") || "";
    if (!/^[0-9A-Z]{4,6}$/.test(co)) return reply("股票代號格式錯誤", 400, cors);

    try {
      if (url.pathname === "/search") {
        const s = url.searchParams.get("s") || "", e = url.searchParams.get("e") || "";
        if (!/^\d{3}\/\d{2}\/\d{2}$/.test(s) || !/^\d{3}\/\d{2}\/\d{2}$/.test(e)) return reply("日期格式錯誤", 400, cors);
        const body = new URLSearchParams({
          step: "00", RADIO_CM: "2", TYPEK: "", CO_MARKET: "", CO_ID: co, PRO_ITEM: "",
          SUBJECT: "內部人持股異動", SDATE: s, EDATE: e, lang: "TW", AN: "",
        });
        const res = await fetch(`${MOPS}/mops/web/ezsearch_query`, {
          method: "POST", body,
          headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        });
        const text = (await res.text()).trim().replace(/^﻿/, "").trim();
        if (text.includes("查詢過於頻繁")) return reply("觀測站表示查詢過於頻繁，請稍後再試", 429, cors);
        return new Response(text, { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
      }

      if (url.pathname === "/detail") {
        const y = url.searchParams.get("y") || "", m = url.searchParams.get("m") || "";
        if (!/^\d{3}$/.test(y) || !/^\d{1,2}$/.test(m)) return reply("年月格式錯誤", 400, cors);
        const target = `${MOPS}/mops/web/ajax_query6_1?encodeURIComponent=1&step=1&firstin=1&off=1&keyword4=&code1=` +
          `&TYPEK2=&checkbtn=&queryName=co_id&inpuType=co_id&TYPEK=all&isnew=false&co_id=${co}` +
          `&year=${y}&month=${m.padStart(2, "0")}`;
        const html = await getWithCookies(target);
        if (html.includes("查詢過於頻繁")) return reply("觀測站表示查詢過於頻繁，請稍後再試", 429, cors);
        return new Response(html, { headers: { ...cors, "Content-Type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/otcprice") {
        // 上櫃股票某個月的每日行情（櫃買中心不允許網頁直接讀，所以由這裡代查）
        const y = url.searchParams.get("y") || "", m = url.searchParams.get("m") || "";
        if (!/^\d{4}$/.test(y) || !/^\d{1,2}$/.test(m)) return reply("年月格式錯誤", 400, cors);
        const res = await fetch(`${TPEX}/www/zh-tw/afterTrading/tradingStock?code=${co}&date=${y}/${m.padStart(2, "0")}/01&response=json`,
          { headers: { "User-Agent": UA } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return new Response(await res.text(), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
      }
    } catch (err) {
      return reply(`查詢失敗：${err.message}`, 502, cors);
    }
    return reply("找不到這個功能", 404, cors);
  },
};

// 觀測站有時回 307 轉址並要求帶 session cookie，這裡手動處理轉址並帶上 cookie
async function getWithCookies(url) {
  let cookie = "";
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...(cookie ? { Cookie: cookie } : {}) }, redirect: "manual" });
    const setCookie = res.headers.get("Set-Cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    if (res.status >= 300 && res.status < 400 && res.headers.get("Location")) {
      url = new URL(res.headers.get("Location"), url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  }
  throw new Error("轉址次數過多");
}

function reply(message, status, cors) {
  return new Response(JSON.stringify({ error: message }), {
    status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

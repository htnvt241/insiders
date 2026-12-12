// 日間／夜間切換：預設夜間；選擇記在這台裝置的瀏覽器裡
// 這個檔放在 <head> 最前面載入，網頁畫出來之前就先套用配色，才不會閃一下白畫面
(function () {
  const KEY = "insiders_theme";
  const root = document.documentElement;
  let theme = "dark";
  try { theme = localStorage.getItem(KEY) || "dark"; } catch (e) {}
  root.dataset.theme = theme;

  function label() { return root.dataset.theme === "dark" ? "夜間" : "日間"; }

  // 在頁首右上角加上切換按鈕
  document.addEventListener("DOMContentLoaded", () => {
    const header = document.querySelector("header.top");
    if (!header) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "theme-btn";
    btn.title = "切換日間／夜間模式";
    btn.innerHTML = '<span class="theme-track"><span class="theme-knob"></span></span><span class="theme-text"></span>';
    btn.querySelector(".theme-text").textContent = label();
    btn.addEventListener("click", () => {
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem(KEY, root.dataset.theme); } catch (e) {}
      btn.querySelector(".theme-text").textContent = label();
      window.dispatchEvent(new Event("themechange"));          // 通知圖表用新配色重畫
    });
    header.appendChild(btn);
  });
})();

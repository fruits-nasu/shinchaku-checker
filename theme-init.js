// 初期表示のちらつきを避けるため、描画前にテーマだけ先に決める。
// 手動選択（light/dark）が保存されていればそれを優先し、なければシステム設定に従う。
(() => {
  let saved = null;
  try { saved = localStorage.getItem("theme"); } catch { saved = null; }
  const dark = saved === "dark" || saved === "light"
    ? saved === "dark"
    : window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", dark);
})();

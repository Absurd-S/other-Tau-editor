// 把各独立场景模块按顺序挂载到 #scenes-root，须在 v2.js / tools.js / ai.js 之前执行。
(function () {
  const root = document.getElementById("scenes-root");
  if (!root || !Array.isArray(window.BATCH1_SCENES)) return;
  root.innerHTML = window.BATCH1_SCENES.join("\n");
})();

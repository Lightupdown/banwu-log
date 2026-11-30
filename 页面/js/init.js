// >>> 页面/js/init.js — 最后加载，所有函数已就绪 <<<
// ===== Init =====
// 根据 URL hash 恢复 Tab（原在 core.js，拆分后必须等所有脚本加载完再执行）
const hashTab = location.hash.replace('#', '');
if (hashTab && pageMap[hashTab]) {
  // Override the default active tab
  document.querySelector('.tab-item.active')?.classList.remove('active');
  document.querySelector('.page.active')?.classList.remove('active');
  switchTab(hashTab);
}

loadToday();
loadTimeline();

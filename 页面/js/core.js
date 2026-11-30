// >>> 页面/js/core.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== DOM Refs =====
const input = document.getElementById('input');
const saveBtn = document.getElementById('saveBtn');
const wordCount = document.getElementById('wordCount');
const feedback = document.getElementById('feedback');
const timelineList = document.getElementById('timelineList');
const autocompleteList = document.getElementById('autocompleteList');
const photoPreview = document.getElementById('photoPreview');
const photoInput = document.getElementById('photoInput');

// ===== State =====
let rosterCache = [];
let acIndex = -1;
let photoDataUrls = [];
let currentTab = 'today';
let categoryFilter = '全部';
let editingId = null;
let searchQuery = '';
let searchTimer = null;

// HTML 转义：渲染用户输入到 innerHTML 前必须调用
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 转义用于 onclick 内嵌 JS 字符串参数（姓名等用户数据）
// ⚠️ 所有调用点都是 `onclick="fn('${jsStr(x)}')"` 这种**双引号属性**，
// 所以必须把双引号也转成 &quot;，否则含 `"` 的数据（如 Excel 导入的姓名）会提前闭合属性、
// 注入新的 on* 事件处理器。HTML 解析器会先把 &quot; 还原成 "，JS 里仍在单引号字符串内，语义不变。
function jsStr(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '&quot;')
    .replace(/\n/g, ' ');
}

// 本地日期（YYYY-MM-DD），用于按"本地天"分组记录，避免 UTC 日期错位
function localDateStr(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 图片压缩：长边超过 1600px 缩小，转 JPEG 0.8，输出 dataURL（手机原图 3-5MB → 约 200-400KB）
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const MAX = 1600;
      let { width, height } = img;
      if (Math.max(width, height) > MAX) {
        const scale = MAX / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); reject(new Error('图片读取失败')); };
    img.src = URL.createObjectURL(file);
  });
}
function onTraceSearch(q) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { searchQuery = q.trim(); loadTimeline(); }, 300);
}

// ===== Init =====
const h = new Date().getHours();
document.getElementById('greeting').textContent =
  h < 5 ? '深夜了' : h < 12 ? '早上好' : h < 18 ? '下午好' : '晚上好';

// ===== Tab Switching =====
const pageMap = { today: 'todayPage', daily: 'dailyPage', traces: 'tracesPage', students: 'studentsPage' };

function switchTab(name) {
  if (currentTab === name && document.getElementById(pageMap[name]).classList.contains('active')) return;
  currentTab = name;
  document.querySelectorAll('.tab-item').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const tabEl = document.querySelector(`.tab-item[data-tab="${name}"]`);
  if (tabEl) tabEl.classList.add('active');
  document.getElementById(pageMap[name]).classList.add('active');

  document.getElementById('fabBtn').style.display = name === 'traces' ? 'flex' : 'none';

  if (name === 'today') loadToday();
  if (name === 'daily') loadDaily();
  if (name === 'traces') { loadTimeline(); input.focus(); }
  if (name === 'students') loadStudents();

  // Save to hash
  if (location.hash !== '#' + name) {
    history.replaceState(null, '', '#' + name);
  }
}

document.querySelectorAll('.tab-item').forEach(tab => {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
});

// Restore tab from hash on load —— 挪到 init.js 执行
//（core.js 解析时 today/daily/traces/students 的函数尚未定义，单文件时代靠函数提升掩盖了这一点）

// Handle back/forward
window.addEventListener('hashchange', () => {
  const tab = location.hash.replace('#', '');
  if (tab && pageMap[tab]) switchTab(tab);
});

// ===== Settings Panel =====
function toggleSettings() {
  const overlay = document.getElementById('settingsOverlay');
  overlay.classList.toggle('show');
  if (overlay.classList.contains('show')) loadSettingsData();
}

function loadSettingsData() {
  loadStats();
  loadPreferences();
}

// ===== 偏好设置：记录后是否让 AI 自动生成待办 =====
// 默认开启；显式关掉才不生成。开关放在设置面板里，随时能反悔。
async function loadPreferences() {
  const el = document.getElementById('settingsAutoTodo');
  if (!el) return;
  try {
    const p = await (await fetch('/api/preferences')).json();
    el.textContent = p?.autoTodo?.enabled === false ? '已关闭' : '已开启';
  } catch { el.textContent = '读取失败'; }
}

async function toggleAutoTodo() {
  const el = document.getElementById('settingsAutoTodo');
  const current = el && el.textContent === '已开启';
  const next = !current;
  if (!next && !confirm('关闭后，新记录不会再自动生成待办。\n\n已经生成的待办不会被删除。确定关闭？')) return;
  try {
    const resp = await fetch('/api/preferences', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoTodo: { enabled: next } }),
    });
    if (!resp.ok) throw new Error();
    const data = await resp.json();
    if (el) el.textContent = data?.autoTodo?.enabled === false ? '已关闭' : '已开启';
    showToast(next ? '已开启自动待办' : '已关闭自动待办');
  } catch { showToast('设置保存失败，请重试'); }
}

// 幂等键：每次「记一笔」生成一个，随请求体发给服务端。
// 离线队列补传时会原样重发同一个 body（含这个键），服务端据此去重 ——
// 否则「POST 成功但本地删除失败」会导致同一条记录被提交两次。
function newClientId() {
  return 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

// ===== 软键盘遮挡兜底 =====
// iOS 的键盘只缩 visualViewport，**不改 layout viewport**：vh / dvh / innerHeight 全不变、
// 页面也不重排。所以底部的按钮不是被「顶出屏幕」，而是被键盘**盖住** ——
// 实测弹窗的保存/取消固定在 y≈630~698，而键盘顶边在 382，重叠 248px，
// 9 个表单都得先手动收起键盘才能点到保存。
//
// 做法：把「键盘占掉的高度」算出来写成 CSS 变量 --kb，让底部元素主动抬起来。
// 布局视口高用 documentElement.clientHeight（不受键盘影响），
// 可视视口高用 visualViewport.height（键盘弹起时会变小）。
const KB_MIN = 60; // 小于这个值视为浏览器自身 chrome 的抖动，不当键盘处理

function syncKeyboardInset() {
  const vv = window.visualViewport;
  if (!vv) return;
  const layoutH = document.documentElement.clientHeight || window.innerHeight;
  const inset = Math.round(layoutH - vv.height - vv.offsetTop);
  document.documentElement.style.setProperty('--kb', inset > KB_MIN ? inset + 'px' : '0px');
}

if (window.visualViewport) {
  // resize 与 scroll 都要听：键盘弹起/收起是 resize，输入框被滚动进视野是 scroll
  window.visualViewport.addEventListener('resize', syncKeyboardInset);
  window.visualViewport.addEventListener('scroll', syncKeyboardInset);
  // 失焦后再校一次，兜住键盘动画期间的中间值
  document.addEventListener('focusout', () => setTimeout(syncKeyboardInset, 300));
  syncKeyboardInset();
}

// ===== 应用外壳高度兜底 =====
// 背景：某些 App 内嵌浏览器（实测 NovaScale 的 WebView）会让 body 的高度声明失效，
// body 退化成「按内容撑开」，表现为 Tab 栏下方露出一大块空白、显示面积变小；
// 而且软键盘弹出/收起后还会复现 —— 因为这类 WebView 收键盘后不一定补发 resize。
//
// 做法：一旦检测到高度不对劲，就给 body 加一个类（样式见 app.css）：
//   position: fixed + 四边归零
// 尺寸由浏览器的「初始包含块」决定，**不依赖 vh/dvh，也不依赖 window.innerHeight**。
// 这点很关键：innerHeight 在软键盘收放后本身就可能是错的，
// 用它去设像素高度会把错误值锁死（上一版就是这么踩的坑）。
//
// CSS 一直正常时（例如 iOS Safari）不会加类，完全不插手。
const APP_VIEWPORT_CLASS = 'app-viewport-fixed';
const APP_HEIGHT_SLACK = 40;
let appHeightTimer = null;

function syncAppHeight() {
  if (document.body.classList.contains(APP_VIEWPORT_CLASS)) return; // 已接管，不用再管
  // 用 layout viewport（documentElement.clientHeight）而不是 innerHeight：
  // 前者不受 iOS 软键盘影响，适合作为「外壳应该多高」的基准。
  const viewport = document.documentElement.clientHeight;
  if (viewport <= 0) return;
  const got = document.body.getBoundingClientRect().height;
  if (Math.abs(got - viewport) > APP_HEIGHT_SLACK) {
    document.body.classList.add(APP_VIEWPORT_CLASS);
  }
}

function scheduleAppHeightSync(delay) {
  clearTimeout(appHeightTimer);
  appHeightTimer = setTimeout(syncAppHeight, delay == null ? 200 : delay);
}

window.addEventListener('load', syncAppHeight);
window.addEventListener('resize', () => scheduleAppHeightSync(200));
window.addEventListener('orientationchange', () => {
  scheduleAppHeightSync(150);
  setTimeout(syncAppHeight, 600); // 转屏动画结束后再校一次
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncAppHeight(); });

// 软键盘：收起后要补两次，因为键盘动画期间量到的还可能是旧值
document.addEventListener('focusout', () => {
  scheduleAppHeightSync(300);
  setTimeout(syncAppHeight, 700);
});

syncAppHeight();

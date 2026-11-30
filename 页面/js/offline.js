// >>> 页面/js/offline.js — 离线队列 + PWA 注册 <<<
// 加载位置：daily.js 之后、init.js 之前（init.js 必须最后）
//
// 解决什么：老师在教室/操场没信号时，「记一笔」不能白记。
// 做法：包一层 window.fetch，只盯 POST /api/record。真发不出去（网络层失败）
// 就把请求体落进 IndexedDB，并返回一个合成的 202 成功响应，让 traces.js 的
// save() 和 record.js 的 submitQuickRecord() 原样跑通、零改动。
// 恢复联网后自动补传，界面上有「待同步 N 条」提示。
//
// 两个关键设计：
//   1. 只有「网络层失败」才入队。服务端返回 4xx/5xx 说明请求本身有问题，
//      要如实暴露给用户，不能假装记上了。
//   2. 入队时补一个 time 字段 = 记录当下。服务端是 localDate(time) 决定归档到
//     哪天，不补的话上午离线记的东西会归到晚上同步那天。

const OFFLINE_DB = 'banwu-offline';
const OFFLINE_STORE = 'pending';
const OFFLINE_DB_VERSION = 1;

let offlinePending = 0;      // 队列中待补传条数
let offlineFlushing = false; // 防止并发补传导致重复提交

// ===== IndexedDB =====
let offlineDbPromise = null;

function offlineDbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB, OFFLINE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
        db.createObjectStore(OFFLINE_STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    // 没有 onblocked 的话：将来 OFFLINE_DB_VERSION 升级、而另一个标签页还持有旧连接时，
    // open() 既不 resolve 也不 reject → queueAdd 永久挂起 → 保存按钮永远停在「保存中」。
    req.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用'));
  });
}

function offlineDb() {
  if (!offlineDbPromise) {
    offlineDbPromise = offlineDbOpen().catch((err) => { offlineDbPromise = null; throw err; });
  }
  return offlineDbPromise;
}

function offlineRun(mode, fn) {
  return offlineDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORE, mode);
    const req = fn(tx.objectStore(OFFLINE_STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

const queueAdd = (item) => offlineRun('readwrite', (s) => s.add(item));
const queueAll = () => offlineRun('readonly', (s) => s.getAll());
const queueDelete = (id) => offlineRun('readwrite', (s) => s.delete(id));
const queueCount = () => offlineRun('readonly', (s) => s.count());

// ===== 界面提示条 =====
function renderOfflineBadge() {
  const bar = document.getElementById('offlineBar');
  if (!bar) return;
  const offline = !navigator.onLine;

  // ⚠️ 这个提前返回必须把 offlineDropped 也算进去：否则「队列已空 + 在线 + 有记录被丢弃」
  // 这种最需要提示的情况反而会直接 return，警告永远显示不出来（实测踩过）。
  if (!offlinePending && !offlineDropped && !offline) { bar.classList.remove('show'); return; }

  if (offlinePending) {
    bar.textContent = offline
      ? `离线中 · ${offlinePending} 条待同步`
      : `${offlinePending} 条待同步 · 点此立即同步`;
    bar.classList.toggle('tappable', !offline);
  } else if (offlineDropped) {
    // 有记录被服务端拒绝而丢弃，必须让用户知道，不能装作全部同步成功。
    // 点一下可以关掉这条警告。
    bar.textContent = `${offlineDropped} 条同步失败已丢弃 · 点此关闭`;
    bar.classList.add('tappable');
  } else {
    bar.textContent = '离线中 · 记录会先存在手机里';
    bar.classList.remove('tappable');
  }
  bar.classList.toggle('has-pending', offlinePending > 0);
  bar.classList.add('show');
}

async function refreshOfflineBadge() {
  try { offlinePending = await queueCount(); } catch { /* 读不到就维持原值 */ }
  renderOfflineBadge();
}

// ===== 补传 =====
const OFFLINE_TIMEOUT_MS = 20000;   // 单条请求超时：没有它，弱网下请求挂死会让 offlineFlushing 永久为 true
let offlineDropped = 0;             // 被服务端明确拒绝（4xx）而丢弃的条数，界面上要说清楚

async function flushOfflineQueue() {
  if (offlineFlushing || !navigator.onLine) return;
  offlineFlushing = true;
  try {
    // 跨标签页串行：IndexedDB 是同源共享的，而 offlineFlushing 只是**本页**变量。
    // 两个标签页同时补传会各读一次队列、各发一次 → 重复记录。有 Web Locks 就用它。
    if (navigator.locks && navigator.locks.request) {
      await navigator.locks.request('banwu-offline-flush', doFlush);
    } else {
      await doFlush();
    }
  } catch {
    // IndexedDB 异常等，静默；下次触发再试
  } finally {
    offlineFlushing = false;
    refreshOfflineBadge();
  }
}

async function doFlush() {
  const items = await queueAll();
  let synced = false;

  for (const item of items) {
    let resp;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), OFFLINE_TIMEOUT_MS);
      try {
        resp = await offlineRealFetch(item.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item.body),
          signal: ctrl.signal,
        });
      } finally { clearTimeout(timer); }
    } catch {
      break; // 网络还没通（或超时），本轮到此为止，留待下次
    }

    if (resp.ok) {
      await queueDelete(item.id);
      offlinePending = Math.max(0, offlinePending - 1);
      synced = true;
      renderOfflineBadge();
      continue;
    }

    if (resp.status >= 400 && resp.status < 500) {
      // 服务端明确拒绝（400 内容为空 / 413 太大 / 401 未登录）：再重发多少次都不会成功。
      // 原先是 `break`，于是一条毒数据会**永久堵住它后面所有记录**，每 30 秒重试一次、
      // 永不放弃，提示条永远显示「N 条待同步」。这里丢弃并计数，让后面的记录能过去。
      await queueDelete(item.id);
      offlinePending = Math.max(0, offlinePending - 1);
      offlineDropped++;
      console.warn('[离线队列] 丢弃一条服务端拒绝的记录，HTTP', resp.status);
      continue;
    }

    break; // 5xx：服务端临时故障，保留这条，下轮再试
  }

  if (synced) {
    // 注意：**不**清 offlineDropped。清了就等于把「有记录被丢弃」这件事瞒下来，
    // 用户会以为全部同步成功。这个警告保留到用户主动点掉为止。
    // 补传成功的记录要出现在界面上，否则用户停在「留痕」页看不到它
    if (typeof currentTab !== 'undefined' && currentTab === 'traces' && typeof loadTimeline === 'function') loadTimeline();
    else if (typeof loadToday === 'function') loadToday();
  }
}

// ===== 拦 POST /api/record =====
const offlineRealFetch = window.fetch.bind(window);

// 服务端设了 ACCESS_TOKEN 时，会话过期/未登录会返 401。
// 必须在这里兜住：Service Worker 可能直接从缓存返回页面外壳，绕过服务端的跳转。
function offlineHandleAuth(resp) {
  if (resp && resp.status === 401 && location.pathname !== '/login.html') {
    location.replace('/login.html');
  }
  return resp;
}

window.fetch = async function (input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  const isRecordPost = method === 'POST' && /\/api\/record\/?(\?|$)/.test(url);

  if (!isRecordPost) return offlineHandleAuth(await offlineRealFetch(input, init));

  try {
    return offlineHandleAuth(await offlineRealFetch(input, init));
  } catch (err) {
    // 网络层失败 → 入队。入队失败就如实抛出，让上层显示「保存失败」，绝不谎报成功。
    let body = {};
    try { body = init && init.body ? JSON.parse(init.body) : {}; } catch { body = {}; }
    if (!body.time) body.time = new Date().toISOString();

    try {
      await queueAdd({ url, body, createdAt: Date.now() });
    } catch {
      throw err;
    }
    await refreshOfflineBadge();
    return new Response(JSON.stringify({ queued: true, offline: true }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};

// ===== 触发时机 =====
// iOS Safari 不支持 Background Sync，所以靠这几个事件兜：联网、切回前台、重新聚焦、定时
window.addEventListener('online', () => { refreshOfflineBadge(); flushOfflineQueue(); });
window.addEventListener('offline', renderOfflineBadge);
window.addEventListener('focus', flushOfflineQueue);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { refreshOfflineBadge(); flushOfflineQueue(); }
});

setInterval(() => {
  if (offlinePending > 0 && navigator.onLine) flushOfflineQueue();
}, 30000);

// 点提示条手动重试
document.addEventListener('click', (e) => {
  if (!e.target || e.target.id !== 'offlineBar') return;
  if (offlinePending > 0) flushOfflineQueue();
  else if (offlineDropped > 0) { offlineDropped = 0; renderOfflineBadge(); } // 关掉失败警告
});

// ===== Service Worker 注册 =====
// 需要安全上下文（HTTPS 或 localhost）；校园局域网明文 HTTP 下这里会静默跳过，
// 离线队列不受影响。
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// 启动即检查一次
refreshOfflineBadge();
if (navigator.onLine) flushOfflineQueue();

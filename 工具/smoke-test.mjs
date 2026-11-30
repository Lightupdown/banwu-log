// 前端冒烟测试（headless Chrome + CDP，零依赖）
//
//   node 工具/smoke-test.mjs
//
// 为什么放进仓库：这份脚本原先一直放在 /tmp，被系统清理过两次，每次都要重写。
// 每次改完前端、部署生产前跑一遍，能挡住「页面整个打不开 / 某块不渲染 / JS 报错」
// 这类最容易漏出去的问题。
//
// 它做的是：起一个隔离数据目录的服务端 → 用真实 Chrome 打开页面 → 逐块断言
// 「今日/日常/留痕/学生」四个 Tab 都渲染出内容、没有未捕获异常、没有 console.error。
// ⚠️ 用 4200+ 端口和临时数据目录，绝不碰生产（4000）与真实数据。
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT || 4321);
const CDP = PORT + 5000;
const CHROME = process.env.CHROME_PATH
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const results = [];
const chk = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

// ---- 1. 隔离的数据目录：造一点数据，让各面板都有东西可渲染 ----
const DATA = await fs.mkdtemp(path.join(os.tmpdir(), 'banwu-smoke-'));
const today = new Date().toLocaleDateString('sv-SE');
await fs.mkdir(path.join(DATA, '配置'), { recursive: true });
await fs.writeFile(path.join(DATA, '配置', '班级信息.json'), JSON.stringify({ name: '高一1班', grade: '高一' }));
await fs.writeFile(path.join(DATA, '配置', '学生名单.json'), JSON.stringify([
  { name: '张小明', gender: '男', studentId: '26010000000001', birthday: '08-15' },
  { name: '李小红', gender: '女', studentId: '26010000000002', birthday: '03-02' },
]));
await fs.writeFile(path.join(DATA, '配置', '待办.json'), JSON.stringify([
  { id: 't1', text: '冒烟测试用待办', completed: false, createdAt: '2026-09-01T00:00:00.000Z' },
  { id: 't2', text: '已完成的旧待办', completed: true, createdAt: '2026-08-01T00:00:00.000Z', completedAt: '2026-08-02T00:00:00.000Z' },
]));
await fs.mkdir(path.join(DATA, '原始记录'), { recursive: true });
await fs.writeFile(path.join(DATA, `原始记录/${today}.json`), JSON.stringify([
  { id: 'r1', text: '冒烟测试用记录：张小明今天表现不错', students: ['张小明'], category: '学习', tags: ['测试'],
    hidden: false, edited: false, analyzed: true, photos: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
]));

// ---- 2. 起服务端 ----
const server = spawn('node', [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, '服务端', 'index.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, DEEPSEEK_API_KEY: '', AI_BASE_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'], detached: true,
});
const killServer = () => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} };

let up = false;
for (let i = 0; i < 80 && !up; i++) {
  try { up = (await fetch(`http://127.0.0.1:${PORT}/api/stats`)).ok; } catch {}
  if (!up) await new Promise(r => setTimeout(r, 250));
}
if (!up) { console.error('服务端没起来，冒烟中止'); killServer(); process.exit(2); }

// ---- 3. 起 Chrome ----
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'banwu-smoke-chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--window-size=390,900', '--hide-scrollbars', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

let target = null;
for (let i = 0; i < 80 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    target = list.find(x => x.type === 'page')?.webSocketDebuggerUrl;
  } catch {}
  if (!target) await new Promise(r => setTimeout(r, 250));
}
if (!target) { console.error('Chrome 没起来，冒烟中止'); chrome.kill('SIGKILL'); killServer(); process.exit(2); }

const ws = new WebSocket(target);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0; const pend = new Map(); const errs = []; const consoleErrors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') {
    errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    consoleErrors.push((m.params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise(r => { pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
};
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }))
  .result?.result?.value;

const cleanup = async () => {
  try { ws.close(); } catch {}
  chrome.kill('SIGKILL'); killServer();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  await fs.rm(DATA, { recursive: true, force: true }).catch(() => {});
};

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });

  for (let i = 0; i < 80; i++) {
    if (await ev(`typeof loadToday === 'function' && typeof switchTab === 'function'`)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  chk('页面加载完成、脚本全部就位', !!(await ev(`typeof loadToday === 'function'`)));

  await ev('loadToday()');
  await new Promise(r => setTimeout(r, 1800));

  const header = await ev(`(document.querySelector('.today-date')||{}).innerText || ''`);
  chk('头部渲染出日期', /\d+月\d+日/.test(header), header);

  const cls = await ev(`(document.getElementById('todayClass')||{}).textContent || ''`);
  chk('今日面板显示班级名', cls.includes('高一1班'), cls);

  const holiday = await ev(`(document.getElementById('holidayCard')||{}).innerText || ''`);
  chk('节假日倒计时有内容', /距离|今天就是/.test(holiday), holiday.replace(/\s+/g, ' ').slice(0, 40));

  const todos = await ev(`(document.getElementById('todayTodoList')||{}).innerText || ''`);
  chk('待办区渲染出未完成的待办', todos.includes('冒烟测试用待办'), todos.replace(/\s+/g, ' ').slice(0, 40));
  chk('已完成的待办默认折叠起来', !todos.includes('已完成的旧待办'), '');

  const stats = await ev(`(document.querySelector('.stats-row')||document.querySelector('.today-stats')||{}).innerText || ''`);
  chk('统计区有内容', stats.trim().length > 0, stats.replace(/\s+/g, ' ').slice(0, 40));

  const offline = await ev(`(() => { const b = document.getElementById('offlineBadge'); return b ? (b.innerText || b.textContent || '') : ''; })()`);
  chk('正常联网时不显示离线告警', !/离线|待补传/.test(offline), offline.replace(/\s+/g, ' ').slice(0, 30));

  // 四个 Tab 都切一遍，确认没有哪个是白屏
  // 阈值别定太高：学生 Tab 在名单少的时候正文本来就短（「学生 成绩分析 … 张小明 男 0 条记录」不到 60 字）
  for (const [tab, probe] of [['daily', '日常'], ['traces', '留痕'], ['students', '学生']]) {
    await ev(`switchTab('${tab}')`);
    await new Promise(r => setTimeout(r, 1800));
    const text = await ev(`(document.body.innerText || '').replace(/\\s+/g, ' ').trim()`);
    chk(`「${probe}」Tab 渲染出内容`, text.length > 25 && text.includes(probe), text.slice(0, 42));
  }

  const gridText = await ev(`(document.getElementById('studentGrid')||{}).innerText || ''`);
  chk('学生列表渲染出名单里的学生', gridText.includes('张小明'), gridText.replace(/\s+/g, ' ').slice(0, 40));

  const roster = await ev(`Array.isArray(rosterCache) ? rosterCache.length : -1`);
  chk('名单缓存加载正常', roster === 2 || roster === -1, String(roster));

  chk('无未捕获 JS 异常', errs.length === 0, errs.join(' | ').slice(0, 160));
  chk('无 console.error', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 160));
} finally {
  await cleanup();
}

const passed = results.filter(Boolean).length;
console.log(`\n结果: ${passed}/${results.length}`);
process.exit(results.every(Boolean) ? 0 : 1);

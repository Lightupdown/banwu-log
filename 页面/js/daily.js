// >>> 页面/js/daily.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Daily Page =====
async function loadDaily() {
  try {
    const resp = await fetch('/api/today');
    const data = await resp.json();
    document.getElementById('dailyLeaves').textContent = data.stats?.todayLeaves ?? '-';
    document.getElementById('dailyDisciplines').textContent = data.stats?.todayDisciplines ?? '-';
    const pts = data.stats?.todayPoints ?? 0;
    document.getElementById('dailyPoints').textContent = pts === 0 ? '0' : (pts > 0 ? `+${pts}` : `${pts}`);

    // Warnings
    const warnBanner = document.getElementById('warningBanner');
    if (data.warnings?.length) {
      warnBanner.style.display = 'block';
      warnBanner.innerHTML = data.warnings.map(w =>
        `<strong>${escapeHtml(w.studentName)}</strong> 累计扣分 ${Math.abs(w.totalPoints)}，已达预警阈值，建议约谈跟进`
      ).join('<br>');
    } else { warnBanner.style.display = 'none'; }

    // 待办必须用「全量」接口。⚠️ 不能用 data.todos —— 它来自 /api/today，服务端做了
    // `todos.filter(t => !t.completed)`，只有未完成的那部分。而 saveTodos() 是整体覆盖写入，
    // 一旦拿子集去覆盖，所有已完成的待办就被物理删除了。
    // 更隐蔽的是：空数组是真值，所以 `data.todos || await fetch(...)` 这个兜底永远不会执行。
    loadTodos(await (await fetch('/api/todos')).json());

    // Rules
    const rules = await (await fetch('/api/rules')).json();
    document.getElementById('rulesDisplay').textContent = `累计扣分 ≥ ${rules.deductionThreshold} 时提醒跟进`;
    document.getElementById('rulesStatus').textContent = rules.enabled ? '已开启' : '已关闭';
  } catch {}

  // Recent records
  try {
    const resp = await fetch('/api/records');
    const records = await resp.json();
    const recent = records.slice(0, 5);
    const el = document.getElementById('dailyRecentRecords');
    if (!recent.length) { el.innerHTML = '<div class="timeline-empty"><p>暂无记录</p></div>'; return; }
    el.innerHTML = recent.map(r => {
      const time = new Date(r.time).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
      const text = escapeHtml(r.text.length > 80 ? r.text.slice(0,80)+'...' : r.text);
      return `<div class="record-card"><div class="item-time">${time}</div><div class="item-text">${text}</div></div>`;
    }).join('');
  } catch {}
}

// ===== Leaves =====
let editingLeaveId = null;
function showLeaveForm() {
  editingLeaveId = null;
  document.getElementById('leaveModal').classList.add('show');
  document.getElementById('leaveStudent').value = '';
  document.getElementById('leaveReason').value = '';
  document.getElementById('leavePickup').value = '';
  document.getElementById('leaveResult').innerHTML = '';
  document.getElementById('leaveStudentList').classList.remove('show');
}
function closeLeaveForm() { document.getElementById('leaveModal').classList.remove('show'); editingLeaveId = null; }
function editLeave(id) {
  const r = currentLeaves.find(x => x.id === id);
  if (!r) return;
  editingLeaveId = id;
  document.getElementById('leaveModal').classList.add('show');
  document.getElementById('leaveStudent').value = r.studentName || '';
  document.getElementById('leaveReason').value = r.reason || '';
  document.getElementById('leavePickup').value = r.pickupPerson || '';
  document.getElementById('leaveResult').innerHTML = '';
  document.getElementById('leaveStudentList').classList.remove('show');
}
async function deleteLeave(id) {
  if (!confirm('确定删除这条请假记录？')) return;
  try {
    const _r = await fetch('/api/leaves/' + id, { method: 'DELETE' });
    if (!_r.ok) throw new Error();
  } catch { showToast('删除失败，请重试'); return; }
  if (commentStudentName) showStudentDetail(commentStudentName);
}
async function submitLeave() {
  const studentName = document.getElementById('leaveStudent').value.trim();
  if (!studentName) { document.getElementById('leaveResult').innerHTML = '<span style="color:var(--danger)">请选择学生</span>'; return; }
  const el = document.getElementById('leaveResult');
  el.innerHTML = '<span style="color:var(--text-2)">保存中...</span>';
  try {
    const body = { studentName, reason: document.getElementById('leaveReason').value.trim(), pickupPerson: document.getElementById('leavePickup').value.trim() };
    if (editingLeaveId) {
      const _r = await fetch('/api/leaves/' + editingLeaveId, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!_r.ok) throw new Error();
    } else {
      const _r = await fetch('/api/leaves', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!_r.ok) throw new Error();
    }
    el.innerHTML = '<span style="color:var(--ok)">已保存</span>';
    const wasEdit = editingLeaveId;
    editingLeaveId = null;
    if (wasEdit && commentStudentName) showStudentDetail(commentStudentName);
    setTimeout(closeLeaveForm, 800);
    loadDaily();
  } catch { el.innerHTML = '<span style="color:var(--danger)">保存失败</span>'; }
}

// ===== Disciplines + Canvas Signature =====
let signatureData = '';
let discPhotoDataUrls = [];
let existingDiscPhotos = [];
let editingDisciplineId = null;
function showDisciplineForm() {
  editingDisciplineId = null;
  existingDiscPhotos = [];
  document.getElementById('disciplineModal').classList.add('show');
  document.getElementById('disciplineStudent').value = '';
  document.getElementById('disciplineIssue').value = '';
  document.getElementById('disciplineResult').value = '';
  document.getElementById('disciplineStudentList').classList.remove('show');
  document.getElementById('disciplStatus').innerHTML = '';
  signatureData = '';
  discPhotoDataUrls = [];
  renderDiscPhotos();
  initSignatureCanvas();
}
function closeDisciplineForm() { document.getElementById('disciplineModal').classList.remove('show'); editingDisciplineId = null; }
function editDiscipline(id) {
  const r = currentDisciplines.find(x => x.id === id);
  if (!r) return;
  editingDisciplineId = id;
  existingDiscPhotos = r.photos || [];
  document.getElementById('disciplineModal').classList.add('show');
  document.getElementById('disciplineStudent').value = r.studentName || '';
  document.getElementById('disciplineIssue').value = r.issue || '';
  document.getElementById('disciplineResult').value = r.result || '';
  document.getElementById('disciplineStudentList').classList.remove('show');
  document.getElementById('disciplStatus').innerHTML = '<span style="color:var(--text-2)">编辑仅修改学生/事项/处理结果，签名与照片保持不变</span>';
  signatureData = '';
  discPhotoDataUrls = [];
  renderDiscPhotos();
  initSignatureCanvas();
}
async function deleteDiscipline(id) {
  if (!confirm('确定删除这条违纪记录？')) return;
  try {
    const _r = await fetch('/api/disciplines/' + id, { method: 'DELETE' });
    if (!_r.ok) throw new Error();
  } catch { showToast('删除失败，请重试'); return; }
  if (commentStudentName) showStudentDetail(commentStudentName);
}

function triggerDiscPhoto() { document.getElementById('discPhotoInput').click(); }
function handleDiscPhotoSelect(input) {
  const files = input.files;
  if (!files.length) return;
  for (const file of files) {
    if (file.size > 15 * 1024 * 1024) { showToast('照片不能超过 15MB'); continue; }
    compressImage(file).then(url => { discPhotoDataUrls.push(url); renderDiscPhotos(); })
      .catch(() => showToast('照片读取失败，请换一张试试'));
  }
  input.value = '';
}
function renderDiscPhotos() {
  const preview = document.getElementById('discPhotoPreview');
  const existing = existingDiscPhotos.map((p, i) =>
    `<div style="position:relative"><img class="photo-thumb" src="${escapeHtml(p)}" alt="已有照片${i+1}"><span style="position:absolute;top:2px;right:4px;font-size:9px;color:var(--text-2);background:rgba(255,255,255,0.75);border-radius:4px;padding:0 3px">已有</span></div>`
  ).join('');
  const news = discPhotoDataUrls.map((url, i) =>
    `<div style="position:relative"><img class="photo-thumb" src="${url}" alt="附件${i+1}"><span class="remove" onclick="discPhotoDataUrls.splice(${i},1);renderDiscPhotos()">&times;</span></div>`
  ).join('');
  preview.innerHTML = existing + news;
  const total = existingDiscPhotos.length + discPhotoDataUrls.length;
  document.getElementById('discPhotoCount').textContent = total ? `${total} 张` : '';
}

function initSignatureCanvas() {
  const canvas = document.getElementById('signatureCanvas');
  const ctx = canvas.getContext('2d');
  // canvas 不接受 var()，从计算样式取令牌解析后的颜色
  const rootStyle = getComputedStyle(document.documentElement);
  ctx.fillStyle = rootStyle.getPropertyValue('--bg').trim() || 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  let drawing = false;

  function getPos(e) {
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return { x: (clientX - rect.left) * (canvas.width / rect.width), y: (clientY - rect.top) * (canvas.height / rect.height) };
  }
  function start(e) { e.preventDefault(); drawing = true; const p = getPos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); }
  function move(e) { e.preventDefault(); if (!drawing) return; const p = getPos(e); ctx.lineTo(p.x, p.y); ctx.strokeStyle = rootStyle.getPropertyValue('--text').trim() || 'black'; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.stroke(); }
  function end() { if (drawing) { drawing = false; signatureData = canvas.toDataURL(); } }

  canvas.onmousedown = start; canvas.onmousemove = move; canvas.onmouseup = end; canvas.onmouseleave = end;
  canvas.ontouchstart = start; canvas.ontouchmove = move; canvas.ontouchend = end;
}
function clearSignature() { signatureData = ''; initSignatureCanvas(); }

async function submitDiscipline() {
  const studentName = document.getElementById('disciplineStudent').value.trim();
  if (!studentName) { showToast('请选择学生'); return; }
  const el = document.getElementById('disciplStatus');
  el.innerHTML = '<span style="color:var(--text-2)">保存中...</span>';
  try {
    const issue = document.getElementById('disciplineIssue').value.trim();
    const result = document.getElementById('disciplineResult').value.trim();
    if (editingDisciplineId) {
      // 编辑只改文本字段，签名与照片保持不变（服务端保留原值）
      const _r = await fetch('/api/disciplines/' + editingDisciplineId, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentName, issue, result }) });
      if (!_r.ok) throw new Error();
    } else {
      const _r = await fetch('/api/disciplines', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentName, issue, result, signature: signatureData, photos: discPhotoDataUrls })
      });
      if (!_r.ok) throw new Error();
    }
    el.innerHTML = '<span style="color:var(--ok)">已保存</span>';
    const wasEdit = editingDisciplineId;
    editingDisciplineId = null;
    if (wasEdit && commentStudentName) showStudentDetail(commentStudentName);
    setTimeout(closeDisciplineForm, 800);
    loadDaily();
  } catch { el.innerHTML = '<span style="color:var(--danger)">保存失败</span>'; }
}

// ===== Points =====
let pointsType = 'deduct';
// 默认 12 项（接口无 presets 字段时的兜底，与服务端 DEFAULT_POINT_PRESETS 保持一致）
const DEFAULT_PRESET_ITEMS = {
  deduct: [
    { label: '迟到', points: 2 }, { label: '未交作业', points: 1 }, { label: '课堂违纪', points: 3 },
    { label: '卫生不合格', points: 1 }, { label: '未穿校服', points: 1 }, { label: '带手机', points: 5 }
  ],
  add: [
    { label: '作业优秀', points: 2 }, { label: '课堂积极', points: 1 }, { label: '助人为乐', points: 3 },
    { label: '卫生标兵', points: 2 }, { label: '进步明显', points: 3 }, { label: '班级贡献', points: 5 }
  ]
};
let presetItems = DEFAULT_PRESET_ITEMS;
let editingPointsId = null;

function showPointsForm() {
  editingPointsId = null;
  document.getElementById('pointsModal').classList.add('show');
  document.getElementById('pointsStudent').value = '';
  document.getElementById('pointsValue').value = '';
  document.getElementById('pointsReason').value = '';
  document.getElementById('pointsResult').innerHTML = '';
  document.getElementById('pointsStudentList').classList.remove('show');
  // 预设从规则接口取，取不到用默认值
  fetch('/api/rules').then(r => r.json()).then(data => {
    presetItems = data.presets || DEFAULT_PRESET_ITEMS;
    setPointsType(pointsType);
  }).catch(() => { presetItems = DEFAULT_PRESET_ITEMS; setPointsType(pointsType); });
  setPointsType('deduct');
}
function closePointsForm() { document.getElementById('pointsModal').classList.remove('show'); editingPointsId = null; }

function editPoints(id) {
  const r = currentPoints.find(x => x.id === id);
  if (!r) return;
  editingPointsId = id;
  document.getElementById('pointsModal').classList.add('show');
  document.getElementById('pointsStudent').value = r.studentName || '';
  document.getElementById('pointsValue').value = r.points || 1;
  document.getElementById('pointsReason').value = r.reason || '';
  document.getElementById('pointsResult').innerHTML = '';
  document.getElementById('pointsStudentList').classList.remove('show');
  const type = r.type === 'add' ? 'add' : 'deduct';
  fetch('/api/rules').then(rr => rr.json()).then(data => {
    presetItems = data.presets || DEFAULT_PRESET_ITEMS;
    setPointsType(type);
  }).catch(() => { presetItems = DEFAULT_PRESET_ITEMS; setPointsType(type); });
  setPointsType(type);
}
async function deletePoints(id) {
  if (!confirm('确定删除这条积分记录？')) return;
  try {
    const _r = await fetch('/api/points/' + id, { method: 'DELETE' });
    if (!_r.ok) throw new Error();
  } catch { showToast('删除失败，请重试'); return; }
  if (commentStudentName) showStudentDetail(commentStudentName);
}

function setPointsType(type) {
  pointsType = type;
  document.getElementById('ptsDeductBtn').style.borderColor = type === 'deduct' ? 'var(--danger)' : 'var(--line)';
  document.getElementById('ptsDeductBtn').style.background = type === 'deduct' ? 'var(--danger-soft)' : 'var(--card)';
  document.getElementById('ptsAddBtn').style.borderColor = type === 'add' ? 'var(--ok)' : 'var(--line)';
  document.getElementById('ptsAddBtn').style.background = type === 'add' ? 'var(--ok-soft)' : 'var(--card)';
  renderPresetButtons();
}

function renderPresetButtons() {
  const items = presetItems[pointsType];
  document.getElementById('presetPoints').innerHTML = items.map(item =>
    `<button onclick="quickPoints(${item.points}, '${jsStr(item.label)}')" style="padding:6px 12px;border-radius:16px;border:1px solid var(--line);background:var(--card);font-size:13px;cursor:pointer;font-family:inherit;white-space:nowrap">${escapeHtml(item.label)} ${pointsType==='deduct'?'-'+item.points:'+'+item.points}</button>`
  ).join('');
}

function quickPoints(pts, reason) {
  document.getElementById('pointsValue').value = pts;
  document.getElementById('pointsReason').value = reason;
}

async function submitPoints() {
  const studentName = document.getElementById('pointsStudent').value.trim();
  const pointsVal = parseInt(document.getElementById('pointsValue').value) || 1;
  const reason = document.getElementById('pointsReason').value.trim() || '手动记录';
  if (!studentName) { document.getElementById('pointsResult').innerHTML = '<span style="color:var(--danger)">请选择学生</span>'; return; }
  const el = document.getElementById('pointsResult');
  el.innerHTML = '<span style="color:var(--text-2)">保存中...</span>';
  try {
    const body = { studentName, type: pointsType, points: pointsVal, reason };
    if (editingPointsId) {
      const _r = await fetch('/api/points/' + editingPointsId, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!_r.ok) throw new Error();
    } else {
      const _r = await fetch('/api/points', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!_r.ok) throw new Error();
    }
    el.innerHTML = '<span style="color:var(--ok)">已保存</span>';
    const wasEdit = editingPointsId;
    editingPointsId = null;
    if (wasEdit && commentStudentName) showStudentDetail(commentStudentName);
    setTimeout(closePointsForm, 800);
    loadDaily();
  } catch { el.innerHTML = '<span style="color:var(--danger)">保存失败</span>'; }
}

// ===== Todos =====
//
// ⚠️⚠️ 这个功能只有一条铁律，改之前必须读：
// todosData **必须始终是全量数组**（含已完成），只有**渲染时**才过滤。
// 因为 saveTodos() 是「整体覆盖写」PUT /api/todos —— 一旦为了「只显示未完成」
// 而只加载未完成的，下一次勾选就会把几百条已完成**物理删除**。
// 这不是假设：2026-09-20 就发生过一次「231 条家访待办被清空」，同一类 bug。
//
// 另一条：渲染出来的行可能被过滤/排序，**可见序号 ≠ 数组下标**，
// 所以每行把真实下标写进 data-i，回调读它，绝不靠渲染顺序反推。
let todosData = [];
let showCompletedTodos = localStorage.getItem('banwu.showCompleted') === '1';

function loadTodos(todos) {
  todosData = Array.isArray(todos) ? todos : [];
  renderTodos();
}

function toggleCompletedSection() {
  showCompletedTodos = !showCompletedTodos;
  localStorage.setItem('banwu.showCompleted', showCompletedTodos ? '1' : '0');
  renderTodos();
}

function todoRowHtml(t, i) {
  const done = !!t.completed;
  // AI 生成的待办给个标记，让老师一眼看出这条不是自己加的
  const aiBadge = t.source === 'ai'
    ? '<span class="todo-ai" title="由 AI 根据留痕自动生成">AI</span>' : '';
  const reason = (t.source === 'ai' && t.reason)
    ? `<div class="todo-reason">${escapeHtml(t.reason)}</div>` : '';
  return `
    <div class="todo-item${done ? ' done' : ''}">
      <input type="checkbox" ${done ? 'checked' : ''} onchange="toggleTodo(${i})" style="width:20px;height:20px;accent-color:var(--ok);flex-shrink:0">
      <div class="todo-body">
        <span class="todo-text">${escapeHtml(t.text)}${aiBadge}</span>
        ${reason}
      </div>
      <button class="todo-del" onclick="deleteTodo(${i})" title="删除">✕</button>
    </div>`;
}

function renderTodos() {
  // 页面上实际存在的待办容器是今日页的 todayTodoList；todoList 是历史遗留 id
  const el = document.getElementById('todoList') || document.getElementById('todayTodoList');
  if (!el) return;

  // 渲染顺序：未完成按创建时间**倒序**（刚记的事最相关），已完成的按完成时间倒序
  const pending = todosData
    .map((t, i) => ({ t, i }))
    .filter(x => !x.t.completed)
    .sort((a, b) => String(b.t.createdAt || '').localeCompare(String(a.t.createdAt || '')));
  const doneList = todosData
    .map((t, i) => ({ t, i }))
    .filter(x => x.t.completed)
    .sort((a, b) => String(b.t.completedAt || b.t.createdAt || '')
      .localeCompare(String(a.t.completedAt || a.t.createdAt || '')));

  const pendingHtml = pending.length
    ? pending.map(x => todoRowHtml(x.t, x.i)).join('')
    : '<div class="todo-empty">暂无待办</div>';

  const doneSection = doneList.length ? `
    <div class="todo-done-head">
      <button class="todo-toggle" onclick="toggleCompletedSection()">
        ${showCompletedTodos ? '▾' : '▸'} 已完成 ${doneList.length} 项
      </button>
      ${showCompletedTodos ? '<button class="todo-clear" onclick="clearCompletedTodos()">清空已完成</button>' : ''}
    </div>
    ${showCompletedTodos ? `<div class="todo-done-list">${doneList.map(x => todoRowHtml(x.t, x.i)).join('')}</div>` : ''}
  ` : '';

  el.innerHTML = pendingHtml + doneSection;
}

async function clearCompletedTodos() {
  const n = todosData.filter(t => t.completed).length;
  if (!n) return;
  if (!confirm(`确定清空 ${n} 项已完成的待办？\n\n只删已完成的，未完成的会全部保留。此操作不可撤销。`)) return;
  const backup = todosData.slice();
  todosData = todosData.filter(t => !t.completed);
  if (!await saveTodos()) { todosData = backup; renderTodos(); return; } // 保存失败就回滚，别让界面骗人
  renderTodos();
  showToast(`已清空 ${n} 项已完成`);
}

function addTodo() { document.getElementById('todoModal').classList.add('show'); document.getElementById('todoInput').value = ''; }
function closeTodoModal() { document.getElementById('todoModal').classList.remove('show'); }
async function submitTodo() {
  const text = document.getElementById('todoInput').value.trim();
  if (!text) return;
  todosData.push({ id: `td_${Date.now()}`, text, completed: false, createdAt: new Date().toISOString() });
  await saveTodos();
  closeTodoModal();
  renderTodos();
}
async function toggleTodo(i) {
  todosData[i].completed = !todosData[i].completed;
  if (todosData[i].completed) {
    todosData[i].completedAt = new Date().toISOString();
  } else {
    delete todosData[i].completedAt;
  }
  await saveTodos();
  renderTodos();
}
async function deleteTodo(i) {
  todosData.splice(i, 1);
  await saveTodos();
  renderTodos();
}
async function saveTodos() {
  try {
    const resp = await fetch('/api/todos', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(todosData) });
    // 原先既不看 resp.ok 也没有 catch —— 失败只抛 unhandled rejection，
    // 而调用方已改本地数组并重绘，界面显示成功，刷新才发现改动没了。
    if (!resp.ok) throw new Error();
    return true;
  } catch {
    showToast('待办保存失败，请检查网络');
    return false;
  }
}
function startVoiceTodo() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) { alert('语音输入需要 HTTPS 或此浏览器不支持'); return; }
  const recognition = new SpeechRecognition();
  recognition.lang = 'zh-CN';
  recognition.interimResults = false;
  recognition.onresult = (e) => {
    const text = e.results[0][0].transcript;
    todosData.push({ id: `td_${Date.now()}`, text, completed: false, createdAt: new Date().toISOString() });
    saveTodos(); renderTodos();
  };
  recognition.start();
}

// ===== Rules =====
// 同班级信息：读取失败就禁止保存，否则空 textarea 一保存就把 12 项常用项目清空
let rulesLoaded = false;

function showRulesForm() {
  rulesLoaded = false;
  document.getElementById('rulesModal').classList.add('show');
  fetch('/api/rules')
    .then(r => { if (!r.ok) throw new Error(); return r.json(); })
    .then(data => {
      document.getElementById('rulesThreshold').value = data.deductionThreshold;
      document.getElementById('rulesEnabled').value = String(data.enabled);
      const presets = data.presets || DEFAULT_PRESET_ITEMS;
      document.getElementById('rulesPresetsDeduct').value = (presets.deduct || []).map(p => `${p.label},${p.points}`).join('\n');
      document.getElementById('rulesPresetsAdd').value = (presets.add || []).map(p => `${p.label},${p.points}`).join('\n');
      rulesLoaded = true;
    })
    .catch(() => showToast('读取规则失败，已禁止保存以免覆盖原设置'));
}
function closeRulesForm() { document.getElementById('rulesModal').classList.remove('show'); }
// 解析"标签,分值"每行一项，兼容中文逗号；坏行跳过
function parsePresetLines(text) {
  return text.split('\n').map(line => {
    const m = line.trim().match(/^(.+?)[,，]\s*(\d+)$/);
    return m ? { label: m[1].trim(), points: parseInt(m[2], 10) } : null;
  }).filter(Boolean);
}
async function saveRules() {
  if (!rulesLoaded) { showToast('规则未读取成功，不能保存'); return; }
  const data = {
    deductionThreshold: parseInt(document.getElementById('rulesThreshold').value) || 10,
    enabled: document.getElementById('rulesEnabled').value === 'true',
    presets: {
      deduct: parsePresetLines(document.getElementById('rulesPresetsDeduct').value),
      add: parsePresetLines(document.getElementById('rulesPresetsAdd').value),
    }
  };
  const _r = await fetch('/api/rules', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!_r.ok) throw new Error();
  closeRulesForm();
  loadDaily();
}

// >>> 页面/js/record.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Quick Record =====
let quickTagCache = '';
// 已选学生（chip 展示，可单个移除）
let quickStudents = [];

function quickRecord(label, category) {
  quickTagCache = label;
  document.getElementById('quickNote').value = '';
  document.getElementById('quickNote').placeholder = `补充说明（${label}）`;
  document.getElementById('quickResult').innerHTML = '';
}

// 快捷记录专用的学生补全：选中后加入 chip 而不是填入输入框，可连续添加多人
function quickStudentAutocomplete() {
  const inp = document.getElementById('quickStudent');
  const list = document.getElementById('quickStudentList');
  const word = inp.value.trim();
  if (!word) { list.classList.remove('show'); list.innerHTML = ''; return; }
  const matches = rosterCache.filter(s => s.name.includes(word) && !quickStudents.includes(s.name)).slice(0, 5);
  if (!matches.length) { list.classList.remove('show'); list.innerHTML = ''; return; }
  list.innerHTML = matches.map(s => `<div class="autocomplete-item" data-name="${escapeHtml(s.name)}" style="border-bottom:0.5px solid var(--bg)"><span class="name">${escapeHtml(s.name).replace(escapeHtml(word), m => `<span class="match">${m}</span>`)}</span></div>`).join('');
  list.classList.add('show');
  list.querySelectorAll('.autocomplete-item').forEach(item => {
    item.addEventListener('mousedown', e => { e.preventDefault(); addQuickStudent(item.dataset.name); });
  });
}

function addQuickStudent(name) {
  name = (name || '').trim();
  if (!name || quickStudents.includes(name)) return;
  quickStudents.push(name);
  document.getElementById('quickStudent').value = '';
  document.getElementById('quickStudentList').classList.remove('show');
  renderQuickChips();
}

function removeQuickStudent(i) {
  quickStudents.splice(i, 1);
  renderQuickChips();
}

function renderQuickChips() {
  document.getElementById('quickStudentChips').innerHTML = quickStudents.map((n, i) =>
    `<span class="quick-chip">${escapeHtml(n)}<span class="quick-chip-x" onclick="removeQuickStudent(${i})">&times;</span></span>`
  ).join('');
}

let quickSubmitting = false; // 防连点：否则同一句话会写进两条记录
async function submitQuickRecord() {
  if (quickSubmitting) return;
  // 输入框里没点成 chip 的名字也算一个学生（兼容旧的手输流程）
  const typed = document.getElementById('quickStudent').value.trim();
  const students = [...quickStudents];
  if (typed && !students.includes(typed)) students.push(typed);
  if (!students.length) { document.getElementById('quickResult').innerHTML = '<span style="color:var(--danger)">请选择学生</span>'; return; }
  if (!quickTagCache) { document.getElementById('quickResult').innerHTML = '<span style="color:var(--danger)">请点击上方标签</span>'; return; }
  const note = document.getElementById('quickNote').value.trim();
  const text = `${students.join('、')}：${quickTagCache}${note ? '（' + note + '）' : ''}`;
  const el = document.getElementById('quickResult');
  quickSubmitting = true;
  el.innerHTML = '<span style="color:var(--text-2)">记录中...</span>';
  try {
    const resp = await fetch('/api/record', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, clientId: newClientId() }) });
    // 必须查 resp.ok：fetch 只在网络层失败时 reject，服务端 4xx/5xx 也会走到这里。
    // 原先不查，导致 500/413/401 时照样显示「已记录」，而输入内容随后被清空 —— 记录静默丢失。
    if (!resp.ok) throw new Error();
    const saved = await resp.json().catch(() => ({}));
    el.innerHTML = saved.queued
      ? '<span style="color:var(--warn)">已存到手机，待同步</span>'
      : '<span style="color:var(--ok)">已记录</span>';
    setTimeout(() => {
      el.innerHTML = '';
      document.getElementById('quickNote').value = '';
      document.getElementById('quickStudent').value = '';
      quickTagCache = '';
      quickStudents = [];
      renderQuickChips();
    }, 1500);
    loadDaily();
  } catch { el.innerHTML = '<span style="color:var(--danger)">记录失败，请重试</span>'; }
  finally { quickSubmitting = false; }
}

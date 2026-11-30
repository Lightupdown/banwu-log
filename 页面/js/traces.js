// >>> 页面/js/traces.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Autocomplete =====
async function loadRoster() {
  try { const resp = await fetch('/api/roster'); rosterCache = await resp.json(); } catch { rosterCache = []; }
}
loadRoster();

function getNameQuery() {
  const pos = input.selectionStart;
  const text = input.value.slice(0, pos);
  const m = text.match(/[一-鿿]+$/);
  if (!m) return '';
  const tail = m[0];
  for (let i = 0; i < tail.length; i++) {
    const suffix = tail.slice(i);
    if (matchRoster(suffix).length) return suffix;
  }
  return '';
}

function getCurrentWord() { return getNameQuery(); }

function matchRoster(word) {
  if (!word || word.length < 1) return [];
  return rosterCache.filter(s => s.name.includes(word)).slice(0, 5);
}

function showAutocomplete(matches, word) {
  if (!matches.length) { hideAutocomplete(); return; }
  acIndex = -1;
  autocompleteList.innerHTML =
    '<div class="autocomplete-hint">Tab 补全 · 点击选择</div>' +
    matches.map((s, i) => {
      const highlighted = escapeHtml(s.name).replace(escapeHtml(word), m => `<span class="match">${m}</span>`);
      return `<div class="autocomplete-item" data-name="${escapeHtml(s.name)}" data-idx="${i}">
        <span class="name">${highlighted}</span>
        <span class="seat">${escapeHtml(s.seat || '')}</span>
      </div>`;
    }).join('');
  autocompleteList.classList.add('show');
  autocompleteList.querySelectorAll('.autocomplete-item').forEach(item => {
    item.addEventListener('mousedown', e => { e.preventDefault(); acceptSuggestion(item.dataset.name); });
  });
}

function hideAutocomplete() { autocompleteList.classList.remove('show'); acIndex = -1; }

function acceptSuggestion(name) {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const after = input.value.slice(pos);
  const word = getCurrentWord();
  const wordStart = pos - word.length;
  input.value = before.slice(0, wordStart) + name + after;
  const newPos = wordStart + name.length;
  input.setSelectionRange(newPos, newPos);
  hideAutocomplete();
  input.dispatchEvent(new Event('input'));
  input.focus();
}

input.addEventListener('input', () => {
  const word = getCurrentWord();
  const matches = matchRoster(word);
  showAutocomplete(matches, word);
});

input.addEventListener('keydown', e => {
  const items = autocompleteList.querySelectorAll('.autocomplete-item');
  if (!autocompleteList.classList.contains('show') || !items.length) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
    return;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    if (acIndex >= 0 && acIndex < items.length) acceptSuggestion(items[acIndex].dataset.name);
    else acceptSuggestion(items[0].dataset.name);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    acIndex = Math.min(acIndex + 1, items.length - 1);
    items.forEach((it, i) => it.classList.toggle('active', i === acIndex));
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    acIndex = Math.max(acIndex - 1, 0);
    items.forEach((it, i) => it.classList.toggle('active', i === acIndex));
  } else if (e.key === 'Escape') {
    hideAutocomplete();
  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault(); hideAutocomplete(); save();
  }
});

input.addEventListener('blur', () => setTimeout(hideAutocomplete, 200));

// ===== Photo Upload =====
function triggerPhotoUpload() { photoInput.click(); }

function handlePhotoSelect(fileInput) {
  const files = fileInput.files;
  if (!files.length) return;
  for (const file of files) {
    if (file.size > 15 * 1024 * 1024) { alert('照片不能超过 15MB'); continue; }
    compressImage(file).then(url => {
      photoDataUrls.push(url);
      renderPhotoPreviews();
    }).catch(() => alert('照片读取失败，请换一张试试'));
  }
  fileInput.value = '';
}

function renderPhotoPreviews() {
  photoPreview.innerHTML = photoDataUrls.map((url, i) =>
    `<div style="position:relative;flex-shrink:0">
      <img class="photo-thumb" src="${url}" alt="照片${i+1}">
      <span class="remove" onclick="removePhoto(${i})">&times;</span>
    </div>`
  ).join('');
}

function removePhoto(i) { photoDataUrls.splice(i, 1); renderPhotoPreviews(); }

// ===== Save Record =====
// 输入框随内容长高：不这样的话框只有 min-height(80px) 那么高，
// 写长一点就只剩两行半可见，用户体感是「只能看到半截、还滑不动」。
// 长到屏幕的 45%（上限写在 app.css 的 max-height）之后才改为内部滚动。
function autoGrowInput() {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}

input.addEventListener('input', () => {
  const len = input.value.trim().length;
  wordCount.textContent = len ? `${len} 字` : '0 字';
  wordCount.classList.toggle('has-content', len > 0);
  saveBtn.classList.toggle('ready', len > 0 || photoDataUrls.length > 0);
  autoGrowInput();
});

// 保存后 AI 是服务端异步跑的（实测 2~15 秒）。保存时立刻刷新时间线，只能看到「分析中」；
// 等分析完成时界面不会自己更新 —— 用户体感就是「AI 不自动分析，得手动点重新分析」。
// 这里盯着刚存的那一条，分析完成就自动再刷一次。
async function watchAnalysis(id) {
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 2000));
    try {
      const resp = await fetch('/api/records?limit=10');
      const list = await resp.json();
      const rec = Array.isArray(list) ? list.find(x => x.id === id) : null;
      if (rec && rec.analyzed) { loadTimeline(); return; }
    } catch { /* 网络抖动，等下一轮 */ }
  }
  loadTimeline(); // 等够了也刷一次，把最新状态拉回来
}

async function save() {
  // 防连点：saveBtn 的 .saving 样式只是 opacity:0.6，拦不住点击；
  // 而 input.value 是在 await 之后才清空的，连点两次会读到同一段文本 → 两条重复记录。
  if (saveBtn.classList.contains('saving')) return;
  const text = input.value.trim();
  if (!text && !photoDataUrls.length) return;
  saveBtn.classList.add('saving');
  saveBtn.classList.remove('ready');
  try {
    const body = { text, clientId: newClientId() };
    if (photoDataUrls.length) body.photos = photoDataUrls;
    const resp = await fetch('/api/record', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!resp.ok) throw new Error();
    const saved = await resp.json().catch(() => ({}));
    showFeedback(saved.queued ? '已存到手机，待同步' : '已保存 · AI 分析中', 'success');
    input.value = '';
    photoDataUrls = [];
    renderPhotoPreviews();
    wordCount.textContent = '0 字';
    wordCount.classList.remove('has-content');
    autoGrowInput(); // 清空后把高度收回去
    loadTimeline();
    if (saved.id) watchAnalysis(saved.id); // 分析完成后自动再刷一次，不用手点「重新分析」
  } catch {
    showFeedback('保存失败，请重试', 'error');
  } finally {
    saveBtn.classList.remove('saving');
    saveBtn.classList.toggle('ready', input.value.trim().length > 0);
    input.focus();
  }
}

function showFeedback(msg, type) {
  feedback.textContent = msg;
  feedback.className = `save-feedback ${type} show`;
  setTimeout(() => feedback.classList.remove('show'), 2200);
}

saveBtn.addEventListener('click', save);

// ===== Voice Input =====
// 浏览器不支持 SpeechRecognition（或无 HTTPS）时按钮保持隐藏，不报错
const SpeechRecognitionImpl = window.SpeechRecognition || window.webkitSpeechRecognition;
const voiceBtn = document.getElementById('voiceBtn');
if (SpeechRecognitionImpl && voiceBtn) voiceBtn.style.display = 'flex';
let voiceRecognizing = false;
function startVoiceInput() {
  if (!SpeechRecognitionImpl || voiceRecognizing) return;
  const recognition = new SpeechRecognitionImpl();
  recognition.lang = 'zh-CN';
  recognition.interimResults = false;
  recognition.onresult = (e) => {
    // 识别结果追加到输入框末尾
    input.value += e.results[0][0].transcript;
    input.dispatchEvent(new Event('input'));
    input.focus();
  };
  const done = () => { voiceRecognizing = false; voiceBtn.classList.remove('recording'); };
  recognition.onend = done;
  recognition.onerror = done;
  voiceRecognizing = true;
  voiceBtn.classList.add('recording');
  recognition.start();
}

// ===== Category Filter =====
document.getElementById('categoryTabs').addEventListener('click', e => {
  if (!e.target.classList.contains('category-chip')) return;
  document.querySelectorAll('.category-chip').forEach(c => c.classList.remove('active'));
  e.target.classList.add('active');
  categoryFilter = e.target.dataset.cat;
  loadTimeline();
});

// ===== Timeline =====
const weekdays = ['周日','周一','周二','周三','周四','周五','周六'];
const PAGE_SIZE = 50;
let timelineOffset = 0;
let timelineHasMore = false;
let timelineLoading = false;

function buildRecordsUrl(offset) {
  const params = [`offset=${offset}`, `limit=${PAGE_SIZE}`];
  if (searchQuery) params.push(`q=${encodeURIComponent(searchQuery)}`);
  if (categoryFilter !== '全部') params.push(`category=${encodeURIComponent(categoryFilter)}`);
  return `/api/records?${params.join('&')}`;
}

async function loadTimeline() {
  timelineOffset = 0;
  timelineHasMore = false;
  await fetchTimelinePage(true);
}

async function loadMoreTimeline() {
  await fetchTimelinePage(false);
}

// 请求序号：原先用 `if (timelineLoading) return` 挡并发，会把**新的筛选/搜索请求静默丢弃**，
// 而调用方 loadTimeline() 已经把 timelineOffset 重置为 0 —— 结果旧请求返回并渲染，
// 列表内容是旧筛选、高亮的 chip 却是新筛选。改成「后发先至」：只认最新一次请求的结果。
let timelineSeq = 0;

async function fetchTimelinePage(reset) {
  // 只有「加载更多」需要防重入（会追加）；筛选/搜索必须能打断旧请求
  if (!reset && timelineLoading) return;
  const seq = ++timelineSeq;
  timelineLoading = true;
  const moreBtn = document.getElementById('loadMoreBtn');
  if (moreBtn) moreBtn.textContent = '加载中...';
  try {
    const resp = await fetch(buildRecordsUrl(reset ? 0 : timelineOffset));
    let records = await resp.json();
    if (seq !== timelineSeq) return;          // 已有更新的请求发出，丢弃这份过期响应
    if (!Array.isArray(records)) records = []; // 401/500 时返回的是 {error}，取 .length 会得到 undefined
    timelineHasMore = records.length === PAGE_SIZE;
    timelineOffset = (reset ? 0 : timelineOffset) + records.length;

    if (reset && !records.length) {
      timelineList.innerHTML = searchQuery
        ? '<div class="timeline-empty"><div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/></svg></div><p>没有匹配的记录</p></div>'
        : '<div class="timeline-empty"><div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></div><p>还没有记录</p></div>';
      return;
    }
    renderTimeline(records, !reset);
  } catch {
    // 过期请求的失败同样要丢弃：用户切了筛选、新请求已经渲染出新列表之后，
    // 旧请求超时报错会把刚渲染好的列表替换成「加载失败」—— 看起来像新筛选挂了。
    // 上面的成功分支有 seq 校验，catch 分支原先漏了。
    if (seq === timelineSeq && reset) timelineList.innerHTML = '<div class="timeline-empty"><p>加载失败</p></div>';
  } finally {
    if (seq === timelineSeq) { // 只有最新一次请求负责复位状态，避免旧请求提前解锁
      timelineLoading = false;
      renderLoadMore();
    }
  }
}

function renderLoadMore() {
  let wrap = document.getElementById('loadMoreWrap');
  if (!timelineHasMore) { if (wrap) wrap.remove(); return; }
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'loadMoreWrap';
    wrap.style.cssText = 'text-align:center;padding:8px 0 20px';
    wrap.innerHTML = '<button id="loadMoreBtn" onclick="loadMoreTimeline()" style="padding:10px 28px;border:1px solid var(--line);border-radius:20px;background:var(--card);font-size:14px;color:var(--primary);cursor:pointer;font-family:inherit">加载更多</button>';
  }
  timelineList.appendChild(wrap); // 保证按钮始终在列表末尾
  document.getElementById('loadMoreBtn').textContent = '加载更多';
}

function renderRecordItem(r) {
  const time = new Date(r.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const tags = (r.tags||[]).map(t => `<span class="tag tag-${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('');
  const students = (r.students||[]).map(s => `<span class="student-tag">${escapeHtml(s)}</span>`).join('');
  const photosHtml = (r.photos||[]).length ?
    `<div class="item-photos">${r.photos.map(p => `<img src="${escapeHtml(p)}" alt="照片">`).join('')}</div>` : '';
  const encodedText = encodeURIComponent(r.text);
  // 刚保存的记录，服务端正在异步分析（实测 2~15 秒）。这期间要显示「AI 分析中」而不是
  // 「AI 未识别」—— 后者看着像失败，会让人以为要手动点重新分析。超过 2 分钟还没出来，
  // 才判定是真的没识别，给重试入口。
  // 注意待分析的条件要带上有图无字的情况：只发图不写字同样会被分析，不能因为没文字就不提示。
  const ageMs = Date.now() - new Date(r.createdAt || r.time || Date.now()).getTime();
  const hasContent = !!(r.text || (r.photos || []).length);
  const analyzing = hasContent && !r.analyzed && !r.analyzeError && ageMs >= 0 && ageMs < 120000;
  const failed = hasContent && !r.analyzed && !!r.analyzeError;
  const pendingHtml = (hasContent && !r.analyzed) ?
    (analyzing
      ? `<div class="item-tags"><span class="pending-tag">AI 分析中…</span></div>`
      : `<div class="item-tags"><span class="pending-tag">${failed ? '分析失败' : '待分析'}</span></div>
     <div class="pending-hint">${failed ? escapeHtml(r.analyzeError) : 'AI 未识别'}，<a onclick="reanalyzeRecord('${r.id}', this)">点击重新分析</a></div>`)
    : '';
  return `<div class="record-wrapper" data-id="${r.id}">
    <div class="record-card">
      <div class="item-time">${time}</div>
      <div class="item-text">${escapeHtml(r.text).replace(/\n/g, '<br>')}</div>
      ${photosHtml}
      ${tags || students ? `<div class="item-tags">${students}${tags}</div>` : ''}
      ${pendingHtml}
    </div>
    <div class="record-actions">
      <div class="action-edit" onclick="editRecord('${r.id}', '${encodedText}')">编辑</div>
      <div class="action-hide" onclick="hideRecord('${r.id}')">隐藏</div>
    </div>
  </div>`;
}

function renderTimeline(records, append) {
  const groups = {};
  for (const r of records) {
    // r.time 是 ISO 时间（服务端存 UTC），按本地日期分组，避免早晨的记录被归到前一天
    const date = localDateStr(new Date(r.time));
    if (!groups[date]) groups[date] = [];
    groups[date].push(r);
  }
  const dates = Object.keys(groups).sort().reverse();
  const todayStr = localDateStr(new Date());
  const yesterdayStr = localDateStr(new Date(Date.now() - 86400000));

  // 追加时若本页第一组与已渲染的最后一个日期相同，合并进该组，避免重复的日期标题
  if (append) {
    const sections = timelineList.querySelectorAll('.day-section');
    const last = sections[sections.length - 1];
    if (last && last.dataset.date === dates[0]) {
      const items = groups[dates[0]];
      last.insertAdjacentHTML('beforeend', items.map(renderRecordItem).join(''));
      const badge = last.querySelector('.day-badge');
      badge.textContent = `${parseInt(badge.textContent, 10) + items.length} 条`;
      dates.shift();
    }
  }

  let html = '';
  for (const date of dates) {
    const items = groups[date];
    const d = new Date(date + 'T00:00:00');
    const isToday = date === todayStr;
    const isYesterday = date === yesterdayStr;
    const label = isToday ? '今天' : isYesterday ? '昨天' : `${d.getMonth()+1}月${d.getDate()}日`;

    html += `<div class="day-section" data-date="${date}"><div class="day-header">
      <span class="day-label">${label}</span>
      <span class="day-weekday">${weekdays[d.getDay()]}</span>
      <span class="day-badge">${items.length} 条</span>
    </div>${items.map(renderRecordItem).join('')}</div>`;
  }

  if (append) {
    const moreWrap = document.getElementById('loadMoreWrap');
    if (moreWrap) moreWrap.insertAdjacentHTML('beforebegin', html);
    else timelineList.insertAdjacentHTML('beforeend', html);
  } else {
    timelineList.innerHTML = html;
  }

  // Swipe（dataset.bound 防止重复绑定）
  document.querySelectorAll('.record-wrapper:not([data-bound])').forEach(wrap => {
    wrap.dataset.bound = '1';
    let startX = 0, startY = 0;
    wrap.addEventListener('touchstart', e => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
    }, { passive: true });
    wrap.addEventListener('touchmove', e => {
      const dx = startX - e.touches[0].clientX;          // 左滑为正
      const dy = Math.abs(startY - e.touches[0].clientY);
      // 只有「明确是横滑」才把按钮划出来：位移够大，而且横向要明显压过纵向。
      // 原先只判断 dx > 30，于是**竖着滚列表时手稍微偏一点就会把按钮划出来**，
      // 手指抬起再一点就命中「隐藏」—— 这是 2026-09-21 那次误隐藏的另一半原因。
      if (dx > 30 && dx > dy * 1.5) wrap.classList.add('swiped');
      else if (dx < -10) wrap.classList.remove('swiped');
    }, { passive: true });
  });
}

// 划出来的按钮不能一直摊在那儿：点别处、或者一开始滚动列表就收起来。
// 只注册一次（traces.js 只在页面加载时执行一次），所以放在函数外面。
document.addEventListener('click', e => {
  const t = e.target;
  if (t && t.closest && t.closest('.record-actions')) return; // 点的是按钮本身，别收
  document.querySelectorAll('.record-wrapper.swiped').forEach(w => w.classList.remove('swiped'));
}, true);
window.addEventListener('scroll', () => {
  document.querySelectorAll('.record-wrapper.swiped').forEach(w => w.classList.remove('swiped'));
}, { passive: true, capture: true });

// ===== Edit / Hide =====
function editRecord(id, encodedText) {
  editingId = id;
  document.getElementById('editInput').value = decodeURIComponent(encodedText);
  document.getElementById('editModal').classList.add('show');
}
function closeEdit() { document.getElementById('editModal').classList.remove('show'); editingId = null; }
async function saveEdit() {
  if (!editingId) return;
  const text = document.getElementById('editInput').value.trim();
  if (!text) return;
  try {
    const resp = await fetch(`/api/record/${editingId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    // 原先不查 ok 也没有 catch：记录已在别的设备被隐藏（404）或服务端 500 时，
    // 弹窗照关、列表重载旧文本 —— 编辑内容静默丢失。
    if (!resp.ok) throw new Error();
    closeEdit();
    loadTimeline();
  } catch {
    showToast('保存失败，请重试');
  }
}
async function hideRecord(id) {
  // 隐藏是「记录从眼前消失」的动作，必须二次确认。
  // 原先点一下就生效：按钮就藏在卡片右边缘（见 app.css 里 pointer-events 那段注释），
  // 误触一次记录当场不见 —— 用户只能去「隐藏记录」里捞，很容易以为数据丢了。
  if (!confirm('确定隐藏这条记录？\n\n它会从留痕列表里移走，可以到「隐藏记录」里恢复。')) return;
  try {
    const r = await fetch(`/api/record/${id}`, { method: 'DELETE' });
    if (!r.ok) throw new Error();
  } catch { showToast('隐藏失败，请重试'); return; }
  const wrap = document.querySelector(`[data-id="${id}"]`);
  if (wrap) { wrap.style.transition = 'all 0.3s'; wrap.style.opacity = '0'; wrap.style.maxHeight = '0'; setTimeout(() => loadTimeline(), 300); }
}
async function reanalyzeRecord(id, el) {
  if (el) el.textContent = '分析中...';
  try {
    const resp = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    if (!resp.ok) throw new Error();
    showToast('分析完成');
    loadTimeline();
  } catch {
    if (el) el.textContent = '分析失败，点击重试';
  }
}

// ===== 隐藏记录（回收站）=====
function showHiddenRecords() {
  document.getElementById('hiddenRecordsModal').classList.add('show');
  loadHiddenRecords();
}
function closeHiddenRecords() { document.getElementById('hiddenRecordsModal').classList.remove('show'); }
async function loadHiddenRecords() {
  const el = document.getElementById('hiddenRecordsList');
  el.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:20px">加载中...</div>';
  try {
    const resp = await fetch('/api/records?hidden=1');
    const records = await resp.json();
    if (!records.length) { el.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:20px">没有隐藏的记录</div>'; return; }
    el.innerHTML = records.map(r => {
      const time = new Date(r.time).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
      return `<div style="display:flex;align-items:center;gap:8px;background:var(--bg);border-radius:12px;padding:10px 12px;margin-bottom:6px">
        <div style="flex:1;min-width:0">
          <div style="font-size:12px;color:var(--text-2)">${time}</div>
          <div style="font-size:14px;margin-top:2px">${escapeHtml(r.text)}</div>
        </div>
        <button onclick="restoreRecord('${jsStr(r.id)}')" style="background:none;border:none;color:var(--primary);font-size:13px;cursor:pointer;font-family:inherit;white-space:nowrap">恢复</button>
      </div>`;
    }).join('');
  } catch { el.innerHTML = '<div style="text-align:center;color:var(--danger);padding:20px">加载失败</div>'; }
}
async function restoreRecord(id) {
  try {
    await fetch(`/api/record/${id}/restore`, { method: 'POST' });
    loadHiddenRecords();
    loadTimeline();
  } catch { showToast('恢复失败，请重试'); }
}

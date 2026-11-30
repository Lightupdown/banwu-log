// >>> 页面/js/students.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Students =====
let allStudents = [];

async function loadStudents() {
  const isDesktop = window.matchMedia('(min-width: 1024px)').matches;
  if (!isDesktop) {
    document.getElementById('studentDetail').classList.remove('active');
    document.getElementById('studentsList').style.display = '';
  }
  try {
    const resp = await fetch('/api/students');
    allStudents = await resp.json();
    renderStudentGrid(allStudents);
  } catch { document.getElementById('studentGrid').innerHTML = '<div class="students-empty" style="grid-column:1/-1">加载失败</div>'; }
}

function filterStudents() {
  const q = document.getElementById('studentSearch').value.trim().toLowerCase();
  const info = document.getElementById('searchInfo');
  if (!q) { info.style.display = 'none'; renderStudentGrid(allStudents); return; }
  const filtered = allStudents.filter(s =>
    s.name.toLowerCase().includes(q) || (s.studentId || '').toLowerCase().includes(q)
  );
  info.style.display = 'block';
  info.textContent = `找到 ${filtered.length} 名学生`;
  renderStudentGrid(filtered);
}

// 头像色板在 app.css（avatar-c0~c7，低饱和 8 色），JS 只输出 class
function getAvatarColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return 'avatar-c' + (Math.abs(hash) % 8);
}

function renderStudentGrid(list) {
  const grid = document.getElementById('studentGrid');
  if (!list.length) { grid.innerHTML = '<div class="students-empty" style="grid-column:1/-1">还没有学生记录</div>'; return; }
  grid.innerHTML = list.map(s => {
    const surname = escapeHtml(s.name ? s.name.charAt(0) : '?');
    const mainTag = s.tags ? Object.entries(s.tags).sort((a,b) => b[1]-a[1])[0] : null;
    const tagHtml = mainTag ? `<span class="main-tag tag-${escapeHtml(mainTag[0])}">${escapeHtml(mainTag[0])}</span>` : '';
    // 这里原来还显示 studentId —— 那个字段其实是「中考准考证号」（见 import-402.ts），
    // 进了高中就没用了，堆在卡片上又长又没意义。详情页里还能看到（并已正名）。
    const meta = escapeHtml(s.gender || '');
    return `<div class="student-card" onclick="showStudentDetail('${jsStr(s.name)}')">
      <div class="student-avatar ${getAvatarColor(s.name)}">${surname}</div>
      <div class="name">${escapeHtml(s.name)}</div>
      ${meta ? `<div class="meta">${meta}</div>` : ''}
      <div class="count">${s.recordCount} 条记录</div>
      ${tagHtml}
    </div>`;
  }).join('');
}

// 请求序号：快速点 A 再点 B 时，A 的慢响应后到会用 A 的数据覆盖 B 的详情，
// 而且 commentStudentName 会被改成 A —— 接着点「生成评语/保存修改」就写到错的学生档案上。
let detailSeq = 0;

async function showStudentDetail(name) {
  const seq = ++detailSeq;
  const isDesktop = window.matchMedia('(min-width: 1024px)').matches;
  const el = document.getElementById('studentDetail');
  if (!isDesktop) {
    document.getElementById('studentsList').style.display = 'none';
    el.classList.add('active');
  }
  el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-2)">加载中...</div>';
  try {
    const resp = await fetch(`/api/student/${encodeURIComponent(name)}`);
    if (seq !== detailSeq) return; // 已经改了看别人，丢弃这份过期响应
    const data = await resp.json();
    const { profile, records, stats: studentStats, leaves = [], disciplines = [], points = [], exams = [] } = data;
    const surname = escapeHtml(profile.name ? profile.name.charAt(0) : '?');
    const meta = [profile.studentId ? `准考证号 ${escapeHtml(profile.studentId)}` : '', escapeHtml(profile.gender || ''), escapeHtml(profile.birthday || '')].filter(Boolean).join(' · ');
    const tagStats = Object.entries(profile.tags || {}).sort((a,b) => b[1]-a[1])
      .map(([tag, count]) => `<span class="stat-chip tag-${escapeHtml(tag)}">${escapeHtml(tag)} ${count}次</span>`).join('');

    // Stats summary row
    const ptsDisplay = studentStats ? `${studentStats.pointsTotal >= 0 ? '+' : ''}${studentStats.pointsTotal}` : '—';
    const statsRow = studentStats ? `
      <div style="display:flex;gap:8px;margin-bottom:14px">
        <div style="flex:1;background:var(--card);border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
          <div style="font-size:20px;font-weight:700;color:${studentStats.pointsTotal >= 0 ? 'var(--ok)' : 'var(--danger)'}">${ptsDisplay}</div>
          <div style="font-size:11px;color:var(--text-2)">积分 (扣${studentStats.pointsDeduct}加${studentStats.pointsAdd})</div>
        </div>
        <div style="flex:1;background:var(--card);border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
          <div style="font-size:20px;font-weight:700;color:var(--warn)">${studentStats.leaveCount}</div>
          <div style="font-size:11px;color:var(--text-2)">请假次数</div>
        </div>
        <div style="flex:1;background:var(--card);border-radius:12px;padding:10px;text-align:center;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
          <div style="font-size:20px;font-weight:700;color:var(--danger)">${studentStats.disciplineCount}</div>
          <div style="font-size:11px;color:var(--text-2)">违纪次数</div>
        </div>
      </div>
    ` : '';

    // 台账明细（请假/违纪/积分），供详情页展示与编辑/删除
    currentLeaves = leaves; currentDisciplines = disciplines; currentPoints = points;
    const ledgerHtml = buildLedgerHtml(leaves, disciplines, points);

    const recordsHtml = records.map(r => {
      const time = new Date(r.time).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
      const tags = (r.tags||[]).map(t => `<span class="tag tag-${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('');
      return `<div class="record-card"><div class="item-time">${time}</div><div class="item-text">${escapeHtml(r.text).replace(/\n/g,'<br>')}</div>${tags?`<div class="item-tags">${tags}</div>`:''}</div>`;
    }).join('');
    const comments = Array.isArray(profile.comments) ? profile.comments : [];
    commentStudentName = profile.name;
    commentList = comments;
    commentTone = 'formal';
    el.innerHTML = `
      <button class="back-btn" onclick="loadStudents()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="15 18 9 12 15 6"/></svg> 返回</button>
      <div class="detail-header">
        <div class="detail-avatar ${getAvatarColor(profile.name)}">${surname}</div>
        <div>
          <div class="detail-name">${escapeHtml(profile.name)}</div>
          ${meta ? `<div class="detail-meta">${meta}</div>` : ''}
        </div>
      </div>
      ${statsRow}
      ${buildProfileHtml(profile)}
      ${buildExamHtml(exams)}
      ${ledgerHtml}
      <div class="detail-summary">${profile.summary ? escapeHtml(profile.summary) : '暂无画像 — 记录越多，AI 画像越准确'}</div>
      ${tagStats ? `<div class="detail-stats">${tagStats}</div>` : ''}
      <div class="detail-records" style="margin-bottom:12px">
        <h3>学期评语</h3>
        <div id="commentMsg"></div>
        <div id="commentEditorWrap" style="display:none;margin-bottom:12px">
          <textarea id="commentEditor" rows="6" style="width:100%;box-sizing:border-box;padding:12px;border:0.5px solid var(--line);border-radius:12px;font-size:15px;font-family:inherit;line-height:1.6;resize:vertical"></textarea>
          <div style="display:flex;gap:8px;margin-top:8px">
            <button onclick="saveComment()" style="flex:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:10px;background:var(--ok);color:var(--card);border:none;border-radius:12px;font-size:14px;cursor:pointer;font-family:inherit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>保存修改</button>
            <button onclick="regenerateComment()" style="flex:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:10px;background:var(--bg);color:var(--primary);border:none;border-radius:12px;font-size:14px;cursor:pointer;font-family:inherit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>重新生成</button>
          </div>
        </div>
        <div id="commentList"></div>
        <div id="commentToneRow" style="display:flex;gap:6px;margin-top:10px">
          <button class="tone-btn" data-tone="formal" onclick="setCommentTone('formal')" style="flex:1;padding:8px 0;border-radius:10px;font-size:13px;cursor:pointer;font-family:inherit;border:1px solid var(--primary);background:var(--primary);color:var(--card)">期末正式</button>
          <button class="tone-btn" data-tone="encourage" onclick="setCommentTone('encourage')" style="flex:1;padding:8px 0;border-radius:10px;font-size:13px;cursor:pointer;font-family:inherit;border:1px solid var(--line);background:var(--bg);color:var(--text)">鼓励为主</button>
          <button class="tone-btn" data-tone="warn" onclick="setCommentTone('warn')" style="flex:1;padding:8px 0;border-radius:10px;font-size:13px;cursor:pointer;font-family:inherit;border:1px solid var(--line);background:var(--bg);color:var(--text)">提醒改进</button>
        </div>
        <button id="commentGenBtn" onclick="generateComment()" style="width:100%;margin-top:8px;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:12px;background:var(--primary);color:var(--card);border:none;border-radius:12px;font-size:15px;cursor:pointer;font-family:inherit">${COMMENT_GEN_HTML}</button>
      </div>
      <div style="margin-bottom:12px;display:flex;gap:8px">
        <button onclick="showEditStudent('${jsStr(profile.name)}')" style="flex:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:12px;background:var(--bg);color:var(--primary);border:none;border-radius:12px;font-size:15px;cursor:pointer;font-family:inherit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>编辑信息</button>
        <button onclick="exportStudent('${jsStr(profile.name)}')" style="flex:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:12px;background:var(--primary);color:var(--card);border:none;border-radius:12px;font-size:15px;cursor:pointer;font-family:inherit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>导出档案</button>
      </div>
      <div class="detail-records"><h3>相关记录 (${records.length})</h3>${recordsHtml || '<p style="color:var(--text-2)">暂无记录</p>'}</div>
    `;
    renderCommentList();
  } catch { el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--danger)">加载失败</div>'; }
}

// ===== 台账明细（请假/违纪/积分） =====
let currentLeaves = [], currentDisciplines = [], currentPoints = [];

function ledgerRow(title, sub, editFn, delFn, id) {
  return `<div style="display:flex;align-items:center;gap:8px;background:var(--card);border-radius:12px;padding:10px 12px;margin-bottom:6px;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
    <span style="flex:1;font-size:14px;line-height:1.4;min-width:0">
      <span style="font-weight:600">${escapeHtml(title)}</span>${sub ? `<div style="font-size:12px;color:var(--text-2);margin-top:2px">${escapeHtml(sub)}</div>` : ''}
    </span>
    <button onclick="${editFn}('${jsStr(id)}')" style="background:none;border:none;color:var(--primary);font-size:13px;cursor:pointer;font-family:inherit">编辑</button>
    <button onclick="${delFn}('${jsStr(id)}')" style="background:none;border:none;color:var(--danger);font-size:13px;cursor:pointer;font-family:inherit">删除</button>
  </div>`;
}

function buildLedgerHtml(leaves, disciplines, points) {
  const leaveRows = leaves.map(l => ledgerRow(
    l.reason || '请假',
    `${l.date || ''}${l.pickupPerson ? ' · ' + escapeHtml(l.pickupPerson) : ''}`,
    'editLeave', 'deleteLeave', l.id
  )).join('');
  const discRows = disciplines.map(d => ledgerRow(
    d.issue || '违纪', d.result || '', 'editDiscipline', 'deleteDiscipline', d.id
  )).join('');
  const ptRows = points.map(p => ledgerRow(
    `${p.type === 'add' ? '+' : '-'}${p.points} ${p.reason || ''}`,
    p.date || '', 'editPoints', 'deletePoints', p.id
  )).join('');
  const sec = (title, rows) => `<div style="margin-bottom:14px">
    <h3 style="font-size:14px;font-weight:600;color:var(--text-2);margin-bottom:8px">${title}</h3>
    ${rows || '<div style="color:var(--text-2);font-size:13px;padding:6px 0">暂无记录</div>'}
  </div>`;
  return `${sec('请假记录', leaveRows)}${sec('违纪记录', discRows)}${sec('积分记录', ptRows)}`;
}

// ===== 家访档案 & 考试成绩（学生详情） =====
function infoRow(label, val) {
  if (!val) return '';
  return `<div style="font-size:14px;line-height:1.55"><span style="color:var(--text-2)">${label}</span> ${escapeHtml(val)}</div>`;
}

function buildProfileHtml(profile) {
  const parent = profile.parentPhones || {};
  const phones = [parent.father ? '父 ' + parent.father : '', parent.mother ? '母 ' + parent.mother : ''].filter(Boolean).join('　');
  const strong = ((profile.subjects && profile.subjects.strong) || []).join('、');
  const weak = ((profile.subjects && profile.subjects.weak) || []).join('、');
  const health = (profile.health && profile.health.length) ? profile.health.join('、')
    : (profile.healthNote && !/无过敏|无特殊|^无$/.test(profile.healthNote) ? profile.healthNote : '');
  const lead = profile.leadership ? [
    (profile.leadership.willing === true ? '高中愿任班干部' : profile.leadership.willing === false ? '高中不愿任' : ''),
    (profile.leadership.roles || []).join('、'),
  ].filter(Boolean).join(' · ') : '';
  const hw = [profile.height, profile.weight && profile.weight !== '—' ? profile.weight : ''].filter(Boolean).join(' / ');

  const html = [
    infoRow('住宿', profile.boarding),
    infoRow('初中', profile.juniorSchool),
    infoRow('身高体重', hw),
    infoRow('家长电话', phones),
    infoRow('优势学科', strong),
    infoRow('薄弱学科', weak),
    infoRow('健康状况', health),
    infoRow('兴趣特长', profile.interests),
    infoRow('暑期网课', profile.summerCourses),
    infoRow('选科意向', profile.elective),
    infoRow('手机约定', profile.phoneRule),
    infoRow('班干部', lead),
  ].join('');

  const followups = (profile.followups || []).map(f => `<li>${escapeHtml(f)}</li>`).join('');
  const followupHtml = followups ? `<div style="margin-top:8px"><div style="color:var(--text-2);font-size:13px;margin-bottom:4px">待跟进事项</div><ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.6">${followups}</ul></div>` : '';
  const photos = profile.photos || [];
  const photoHtml = photos.length ? `<div style="margin-top:10px"><div style="color:var(--text-2);font-size:13px;margin-bottom:6px">家访照片 (${photos.length})</div><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px">${photos.map(p => {
    const base = String(p).split('/').pop();
    return `<a href="/api/profile-photo/${encodeURIComponent(base)}" target="_blank" rel="noopener"><img src="/api/profile-photo/${encodeURIComponent(base)}" loading="lazy" alt="" style="width:100%;aspect-ratio:3/4;object-fit:cover;border-radius:8px;display:block;background:var(--bg)"></a>`;
  }).join('')}</div></div>` : '';

  if (!html && !followupHtml && !photoHtml) return '';
  return `<div class="detail-records" style="margin-bottom:12px"><h3>家访档案</h3>${html}${followupHtml}${photoHtml}</div>`;
}

function buildExamHtml(exams) {
  if (!exams || !exams.length) return '';
  const rows = exams.map(e => {
    const subChips = (e.subjects || []).map(sub => {
      const v = (e.scores || {})[sub];
      const shown = v === undefined || v === null ? '—' : v;
      return `<span style="background:var(--bg);border-radius:8px;padding:3px 8px;font-size:12px">${escapeHtml(sub)} <b style="color:var(--primary)">${shown}</b></span>`;
    }).join('');
    const rank = e.rank ? `班级第 ${e.rank}/${e.classSize}` : `共 ${e.classSize} 人参考`;
    return `<div style="background:var(--card);border-radius:12px;padding:12px;margin-bottom:8px;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
      <div style="display:flex;justify-content:space-between;align-items:baseline">
        <span style="font-size:14px;font-weight:600">${escapeHtml(e.name)}</span>
        <span style="font-size:12px;color:var(--text-2)">${escapeHtml(e.date)}</span>
      </div>
      <div style="margin:6px 0">总分 <b style="color:var(--primary);font-size:20px">${e.total}</b> <span style="color:var(--text-2);font-size:12px">· ${rank}</span></div>
      <div style="display:flex;flex-wrap:wrap;gap:6px">${subChips}</div>
    </div>`;
  }).join('');
  return `<div class="detail-records" style="margin-bottom:12px"><h3>考试成绩 (${exams.length})</h3>${rows}</div>`;
}

// ===== 学期评语 =====
let commentStudentName = '';
let commentList = [];
let commentTone = 'formal';
// 「生成评语」按钮内容（SVG 图标 + 文字），生成完恢复时复用
const COMMENT_GEN_HTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>生成评语';

function setCommentTone(tone) {
  commentTone = tone;
  document.querySelectorAll('#commentToneRow .tone-btn').forEach(b => {
    const active = b.dataset.tone === tone;
    b.style.background = active ? 'var(--primary)' : 'var(--bg)';
    b.style.color = active ? 'var(--card)' : 'var(--text)';
    b.style.border = active ? '1px solid var(--primary)' : '1px solid var(--line)';
  });
}

function renderCommentList() {
  const el = document.getElementById('commentList');
  if (!el) return;
  if (!commentList.length) {
    el.innerHTML = '<div style="color:var(--text-2);font-size:14px;padding:8px 0">还没有评语，点下方生成</div>';
    return;
  }
  // 最新的在前
  el.innerHTML = commentList.slice().reverse().map(c => {
    const date = c.createdAt ? new Date(c.createdAt).toLocaleDateString('zh-CN') : '';
    return `<div style="background:var(--card);border-radius:12px;padding:12px;margin-bottom:8px;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
      <div style="font-size:12px;color:var(--text-2);margin-bottom:4px">${date}</div>
      <div style="font-size:14px;line-height:1.6">${escapeHtml(c.text)}</div>
    </div>`;
  }).join('');
}

async function generateComment() {
  const name = commentStudentName;
  if (!name) return;
  const btn = document.getElementById('commentGenBtn');
  const msg = document.getElementById('commentMsg');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '生成中...';
  msg.innerHTML = '';
  try {
    const resp = await fetch('/api/comment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, tone: commentTone })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || '生成失败，请重试');
    commentList = data.comments || [];
    renderCommentList();
    document.getElementById('commentEditorWrap').style.display = '';
    document.getElementById('commentEditor').value = data.text;
    msg.innerHTML = '<span style="color:var(--ok);font-size:14px">已生成并存入档案，可直接修改后保存</span>';
  } catch (e) {
    msg.innerHTML = `<span style="color:var(--danger);font-size:14px">${escapeHtml(e.message || '生成失败，请重试')}</span>`;
  } finally {
    btn.disabled = false;
    btn.innerHTML = COMMENT_GEN_HTML;
  }
}

async function saveComment() {
  const name = commentStudentName;
  const msg = document.getElementById('commentMsg');
  const text = document.getElementById('commentEditor').value.trim();
  if (!name || !text) { msg.innerHTML = '<span style="color:var(--danger);font-size:14px">评语不能为空</span>'; return; }
  // 编辑的是最新一条（数组末尾）
  if (commentList.length) commentList[commentList.length - 1].text = text;
  else commentList = [{ text, createdAt: new Date().toISOString() }];
  msg.innerHTML = '<span style="color:var(--text-2);font-size:14px">保存中...</span>';
  try {
    const resp = await fetch('/api/comment', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, comments: commentList })
    });
    if (!resp.ok) throw new Error();
    renderCommentList();
    msg.innerHTML = '<span style="color:var(--ok);font-size:14px">已保存</span>';
  } catch { msg.innerHTML = '<span style="color:var(--danger);font-size:14px">保存失败，请重试</span>'; }
}

function regenerateComment() {
  if (!confirm('将基于最新档案重新生成一条评语，已生成的评语会保留在下方历史列表中。继续？')) return;
  generateComment();
}

// ===== Edit Student Info =====
let editingStudentName = '';
async function showEditStudent(name) {
  editingStudentName = name;
  document.getElementById('editStudentModal').classList.add('show');
  document.getElementById('editStudentTitle').textContent = `编辑：${name}`;
  document.getElementById('editStudentResult').innerHTML = '';
  try {
    const roster = await (await fetch('/api/roster')).json();
    const s = roster.find(x => x.name === name) || {};
    document.getElementById('editStudentId').value = s.studentId || '';
    document.getElementById('editStudentGender').value = s.gender || '';
    document.getElementById('editStudentBirthday').value = s.birthday || '';
  } catch {}
}
function closeEditStudent() { document.getElementById('editStudentModal').classList.remove('show'); editingStudentName = ''; }
async function saveEditStudent() {
  if (!editingStudentName) return;
  const birthday = document.getElementById('editStudentBirthday').value.trim();
  if (birthday && !/^\d{2}-\d{2}$/.test(birthday)) {
    document.getElementById('editStudentResult').innerHTML = '<span style="color:var(--danger)">生日格式为 MM-DD，如 03-15</span>';
    return;
  }
  const el = document.getElementById('editStudentResult');
  el.innerHTML = '<span style="color:var(--text-2)">保存中...</span>';
  try {
    const resp = await fetch(`/api/roster/${encodeURIComponent(editingStudentName)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: document.getElementById('editStudentId').value.trim(),
        gender: document.getElementById('editStudentGender').value,
        birthday,
      })
    });
    if (!resp.ok) throw new Error();
    el.innerHTML = '<span style="color:var(--ok)">已保存</span>';
    const name = editingStudentName;
    setTimeout(() => { closeEditStudent(); showStudentDetail(name); }, 600);
    loadRoster();
  } catch { el.innerHTML = '<span style="color:var(--danger)">保存失败</span>'; }
}

// ===== Export Student Profile (print) =====
async function exportStudent(name) {
  showToast('正在生成档案...');
  try {
    const [studentResp, classResp] = await Promise.all([
      fetch(`/api/student/${encodeURIComponent(name)}`),
      fetch('/api/class-info'),
    ]);
    const { profile, records, stats: s, leaves = [], disciplines = [], points = [], exams = [] } = await studentResp.json();
    const classInfo = await classResp.json();

    const meta = [classInfo.name, profile.studentId ? `准考证号 ${profile.studentId}` : '', profile.gender, profile.birthday ? `生日 ${profile.birthday}` : ''].filter(Boolean).map(escapeHtml).join(' · ');
    const tagLine = Object.entries(profile.tags || {}).sort((a,b) => b[1]-a[1])
      .map(([t, c]) => `${escapeHtml(t)} ${c}次`).join('，');

    // 家访档案摘要
    const parent = profile.parentPhones || {};
    const profilePairs = [
      ['住宿', profile.boarding], ['初中', profile.juniorSchool],
      ['家长电话', [parent.father ? '父 ' + parent.father : '', parent.mother ? '母 ' + parent.mother : ''].filter(Boolean).join('；')],
      ['优势学科', ((profile.subjects && profile.subjects.strong) || []).join('、')],
      ['薄弱学科', ((profile.subjects && profile.subjects.weak) || []).join('、')],
      ['健康状况', (profile.health || []).join('、')],
      ['选科意向', profile.elective], ['手机约定', profile.phoneRule],
      ['待跟进', (profile.followups || []).join('；')],
    ];
    const profileHtml = profilePairs.filter(x => x[1]).map(x => `<div class="pv-record"><b>${escapeHtml(x[0])}</b> ${escapeHtml(x[1])}</div>`).join('');
    const examHtml = exams.map(e => {
      const subs = (e.subjects || []).map(sub => `${escapeHtml(sub)} ${(e.scores || {})[sub] ?? '—'}`).join(' · ');
      return `<div class="pv-record">${escapeHtml(e.name)}（${escapeHtml(e.date)}）总分 <b>${e.total}</b> · 班级第 ${e.rank}/${e.classSize} · ${subs}</div>`;
    }).join('');
    const recordsHtml = records.map(r => {
      const time = new Date(r.time).toLocaleString('zh-CN', { year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
      const cat = r.category && r.category !== '其他' ? `<span class="pv-cat">${escapeHtml(r.category)}</span>` : '';
      return `<div class="pv-record"><span class="pv-time">${time}</span>${cat}${escapeHtml(r.text).replace(/\n/g, '<br>')}</div>`;
    }).join('');

    const comments = Array.isArray(profile.comments) ? profile.comments : [];
    const commentsHtml = comments.slice().reverse().map(c => `<div class="pv-record">${escapeHtml(c.text)}</div>`).join('');
    const leaveHtml = leaves.map(l => `<div class="pv-record"><span class="pv-time">${escapeHtml(l.date || '')}</span>${escapeHtml(l.reason || '请假')}${l.pickupPerson ? '（' + escapeHtml(l.pickupPerson) + '）' : ''}</div>`).join('');
    const discHtml = disciplines.map(d => `<div class="pv-record"><span class="pv-time">${escapeHtml(d.date || '')}</span>${escapeHtml(d.issue || '违纪')}${d.result ? ' — ' + escapeHtml(d.result) : ''}</div>`).join('');
    const ptHtml = points.map(p => `<div class="pv-record"><span class="pv-time">${escapeHtml(p.date || '')}</span>${p.type === 'add' ? '+' : '-'}${p.points} ${escapeHtml(p.reason || '')}</div>`).join('');

    document.getElementById('printView').innerHTML = `
      <div class="pv-title">${escapeHtml(profile.name)} · 成长档案</div>
      <div class="pv-meta">${meta} · 导出时间 ${new Date().toLocaleString('zh-CN')}</div>
      <div class="pv-stats">
        <span><b>${records.length}</b> 条记录</span>
        <span>积分 <b>${s.pointsTotal >= 0 ? '+' : ''}${s.pointsTotal}</b>（加${s.pointsAdd} 扣${s.pointsDeduct}）</span>
        <span>请假 <b>${s.leaveCount}</b> 次</span>
        <span>违纪 <b>${s.disciplineCount}</b> 次</span>
      </div>
      ${profile.summary ? `<div class="pv-section">综合画像</div><div class="pv-record">${escapeHtml(profile.summary)}</div>` : ''}
      ${tagLine ? `<div class="pv-section">类别统计</div><div class="pv-record">${tagLine}</div>` : ''}
      ${profileHtml ? `<div class="pv-section">家访档案</div>${profileHtml}` : ''}
      ${examHtml ? `<div class="pv-section">考试成绩</div>${examHtml}` : ''}
      ${commentsHtml ? `<div class="pv-section">学期评语</div>${commentsHtml}` : ''}
      ${leaveHtml ? `<div class="pv-section">请假记录</div>${leaveHtml}` : ''}
      ${discHtml ? `<div class="pv-section">违纪记录</div>${discHtml}` : ''}
      ${ptHtml ? `<div class="pv-section">积分记录</div>${ptHtml}` : ''}
      <div class="pv-section">全部记录（${records.length}）</div>
      ${recordsHtml || '<div class="pv-record">暂无记录</div>'}
    `;
    document.body.classList.add('printing');
    window.print();
    setTimeout(() => document.body.classList.remove('printing'), 500);
  } catch { showToast('生成失败，请重试'); }
}

// Add student
function showAddStudent() {
  document.getElementById('addStudentModal').classList.add('show');
  document.getElementById('addStudentName').value = '';
  document.getElementById('addStudentId').value = '';
  document.getElementById('addStudentGender').value = '';
  document.getElementById('addStudentBirthday').value = '';
  document.getElementById('addStudentResult').innerHTML = '';
}
function closeAddStudent() { document.getElementById('addStudentModal').classList.remove('show'); }
async function submitAddStudent() {
  const name = document.getElementById('addStudentName').value.trim();
  if (!name) { document.getElementById('addStudentResult').innerHTML = '<span style="color:var(--danger)">请输入姓名</span>'; return; }
  const el = document.getElementById('addStudentResult');
  el.innerHTML = '<span style="color:var(--text-2)">添加中...</span>';
  try {
    // Add to roster
    const rosterResp = await fetch('/api/roster');
    const roster = await rosterResp.json();
    // 生日提醒按 MM-DD 比对，date 输入给出 YYYY-MM-DD，取后 5 位存 MM-DD
    const birthdayRaw = document.getElementById('addStudentBirthday').value;
    const birthday = birthdayRaw ? birthdayRaw.slice(5) : '';
    roster.push({
      name,
      studentId: document.getElementById('addStudentId').value.trim(),
      gender: document.getElementById('addStudentGender').value,
      birthday,
      seat: ''
    });
    await fetch('/api/roster/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ students: roster })
    });
    el.innerHTML = '<span style="color:var(--ok)">添加成功</span>';
    setTimeout(closeAddStudent, 800);
    loadStudents();
    loadRoster();
  } catch { el.innerHTML = '<span style="color:var(--danger)">添加失败</span>'; }
}

// ===== Roster Management =====
async function showRosterList() {
  toggleSettings();
  document.getElementById('rosterModal').classList.add('show');
  const el = document.getElementById('rosterListContent');
  el.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:20px">加载中...</div>';
  try {
    const resp = await fetch('/api/roster');
    const roster = await resp.json();
    if (!roster.length) { el.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:20px">名单为空，请先导入</div>'; return; }
    el.innerHTML = roster.map(s =>
      `<div class="roster-item">
        <div><div class="name">${escapeHtml(s.name)}</div><div class="info">${[s.gender, s.seat].filter(Boolean).map(escapeHtml).join(' · ') || '—'}</div></div>
        <button class="delete-btn" onclick="deleteRosterStudent('${jsStr(s.name)}')">删除</button>
      </div>`
    ).join('');
  } catch { el.innerHTML = '<div style="text-align:center;color:var(--danger);padding:20px">加载失败</div>'; }
}
function closeRosterModal() { document.getElementById('rosterModal').classList.remove('show'); }
async function deleteRosterStudent(name) {
  if (!confirm(`确定删除"${name}"？`)) return;
  try {
    const r = await fetch(`/api/roster/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error();
  } catch { showToast('删除失败，请重试'); return; }
  showRosterList();
  loadStats();
  loadRoster();
}

function showExcelUpload() {
  toggleSettings();
  document.getElementById('excelModal').classList.add('show');
  document.getElementById('excelResult').innerHTML = '';
  document.getElementById('excelFile').value = '';
}
function closeExcelModal() { document.getElementById('excelModal').classList.remove('show'); }
async function handleExcelFile(input) {
  const file = input.files[0];
  if (!file) return;
  const el = document.getElementById('excelResult');
  el.innerHTML = '<div style="color:var(--text-2)">导入中...</div>';
  const formData = new FormData();
  formData.append('file', file);
  try {
    const resp = await fetch('/api/roster/upload', { method: 'POST', body: formData });
    const data = await resp.json();
    if (data.ok) {
      el.innerHTML = `<div style="color:var(--ok)">成功导入 ${data.count} 名学生</div>`;
      loadStats(); loadRoster();
    } else {
      el.innerHTML = `<div style="color:var(--danger)">${escapeHtml(data.error || "")}</div>`;
    }
  } catch { el.innerHTML = '<div style="color:var(--danger)">上传失败</div>'; }
}

function showBatchAdd() {
  toggleSettings();
  document.getElementById('batchModal').classList.add('show');
  document.getElementById('batchInput').value = '';
  document.getElementById('batchResult').innerHTML = '';
}
function closeBatchModal() { document.getElementById('batchModal').classList.remove('show'); }
async function submitBatch() {
  const text = document.getElementById('batchInput').value.trim();
  if (!text) return;
  const el = document.getElementById('batchResult');
  el.innerHTML = '<div style="color:var(--text-2)">添加中...</div>';
  try {
    const resp = await fetch('/api/roster/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const data = await resp.json();
    if (data.ok) {
      el.innerHTML = `<div style="color:var(--ok)">新增 ${data.added} 人，共 ${data.total} 人</div>`;
      loadStats(); loadRoster();
    } else {
      el.innerHTML = `<div style="color:var(--danger)">${escapeHtml(data.error || "")}</div>`;
    }
  } catch { el.innerHTML = '<div style="color:var(--danger)">添加失败</div>'; }
}

// ===== Export =====
async function exportData() {
  try {
    const resp = await fetch('/api/records');
    const records = await resp.json();
    const blob = new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `班务记录_${localDateStr(new Date())}.json`;
    a.click(); URL.revokeObjectURL(url);
  } catch { alert('导出失败'); }
}

function showToast(msg) {
  const toast = document.createElement('div');
  toast.textContent = msg;
  Object.assign(toast.style, {
    position:'fixed',bottom:'120px',left:'50%',transform:'translateX(-50%)',
    background:'rgba(0,0,0,0.75)',color:'var(--card)',padding:'10px 20px',
    borderRadius:'20px',fontSize:'14px',zIndex:'100',transition:'opacity 0.3s',
    fontFamily:'inherit'
  });
  document.body.appendChild(toast);
  setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 1800);
}

function exportPDF() {
  window.print();
}

// ===== Student Autocomplete for Forms =====
function studentAutocomplete(inputId, listId) {
  const inp = document.getElementById(inputId);
  const list = document.getElementById(listId);
  const word = inp.value.trim();
  if (!word || word.length < 1) { list.classList.remove('show'); list.innerHTML = ''; return; }
  const matches = rosterCache.filter(s => s.name.includes(word)).slice(0, 5);
  if (!matches.length) { list.classList.remove('show'); list.innerHTML = ''; return; }
  list.innerHTML = matches.map(s => `<div class="autocomplete-item" data-name="${escapeHtml(s.name)}" style="border-bottom:0.5px solid var(--bg)"><span class="name">${escapeHtml(s.name).replace(escapeHtml(word), m => `<span class="match">${m}</span>`)}</span></div>`).join('');
  list.classList.add('show');
  list.querySelectorAll('.autocomplete-item').forEach(item => {
    item.addEventListener('mousedown', e => { e.preventDefault(); inp.value = item.dataset.name; list.classList.remove('show'); });
  });
}

// ===== 成绩分析（第三轮新增，依赖 GET/POST/DELETE /api/exam(s)） =====
const BAND_LABELS = ['<60', '60-69', '70-79', '80-89', '90-100'];
// 分段配色在 app.css（band-c0~c4 底色 / band-t0~t4 文字色）

function showExams() {
  document.getElementById('examModal').classList.add('show');
  document.getElementById('examModalTitle').textContent = '成绩分析';
  renderExamList();
}
function closeExams() { document.getElementById('examModal').classList.remove('show'); }

async function renderExamList() {
  document.getElementById('examModalTitle').textContent = '成绩分析';
  const el = document.getElementById('examContent');
  const today = localDateStr(new Date());
  el.innerHTML = `
    <div style="background:var(--bg);border-radius:12px;padding:12px;margin-bottom:14px">
      <div style="font-size:14px;font-weight:600;margin-bottom:8px">导入考试（Excel）</div>
      <div style="display:flex;gap:6px;margin-bottom:8px">
        <input type="text" id="examNameInput" placeholder="考试名称，如：三月月考" style="flex:1;padding:8px 10px;border:1px solid var(--line);border-radius:10px;font-size:14px;font-family:inherit;outline:none;min-width:0">
        <input type="date" id="examDateInput" value="${today}" style="padding:8px 6px;border:1px solid var(--line);border-radius:10px;font-size:13px;font-family:inherit;outline:none">
      </div>
      <input type="file" id="examFile" accept=".xlsx,.xls" style="display:none" onchange="handleExamFile(this)">
      <button class="upload-btn" onclick="pickExamFile()"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>选择 Excel 导入</button>
      <div style="font-size:12px;color:var(--text-2);margin-top:6px">第一列"姓名"，其余列是科目；名单外的学生会被跳过</div>
      <div id="examImportResult" style="margin-top:8px;font-size:14px"></div>
    </div>
    <div id="examListBody"><div style="text-align:center;color:var(--text-2);padding:16px">加载中...</div></div>
  `;
  try {
    const exams = await (await fetch('/api/exams')).json();
    const body = document.getElementById('examListBody');
    if (!exams.length) { body.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:16px">还没有考试，先导入一份成绩单</div>'; return; }
    body.innerHTML = exams.map(e => `
      <div class="exam-item" onclick="showExamDetail('${e.id}')">
        <div>
          <div style="font-size:15px;font-weight:600">${escapeHtml(e.name)}</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:2px">${e.date} · ${e.subjectCount} 科 · ${e.studentCount} 人</div>
        </div>
        <button class="delete-btn" onclick="event.stopPropagation();deleteExam('${e.id}')">删除</button>
      </div>`).join('');
  } catch {
    document.getElementById('examListBody').innerHTML = '<div style="text-align:center;color:var(--danger);padding:16px">加载失败</div>';
  }
}

function pickExamFile() {
  const name = document.getElementById('examNameInput').value.trim();
  if (!name) {
    document.getElementById('examImportResult').innerHTML = '<span style="color:var(--danger)">先填考试名称</span>';
    return;
  }
  document.getElementById('examFile').click();
}

async function handleExamFile(input) {
  const file = input.files[0];
  if (!file) return;
  const el = document.getElementById('examImportResult');
  const name = document.getElementById('examNameInput').value.trim();
  const date = document.getElementById('examDateInput').value;
  el.innerHTML = '<span style="color:var(--text-2)">导入中...</span>';
  const formData = new FormData();
  formData.append('name', name);
  formData.append('date', date);
  formData.append('file', file);
  try {
    const resp = await fetch('/api/exams/upload', { method: 'POST', body: formData });
    const data = await resp.json();
    if (data.ok) {
      const skipped = (data.skipped || []).length ? `<div style="color:var(--warn);font-size:13px;margin-top:2px">已跳过名单外：${data.skipped.map(escapeHtml).join('、')}</div>` : '';
      el.innerHTML = `<div style="color:var(--ok)">已导入「${escapeHtml(data.exam.name)}」：${data.exam.studentCount} 人 · ${data.exam.subjects.length} 科</div>${skipped}`;
      document.getElementById('examNameInput').value = '';
      renderExamList();
      document.getElementById('examImportResult').innerHTML = el.innerHTML;
    } else {
      el.innerHTML = `<span style="color:var(--danger)">${escapeHtml(data.error || '导入失败')}</span>`;
    }
  } catch { el.innerHTML = '<span style="color:var(--danger)">上传失败，请重试</span>'; }
}

async function deleteExam(id) {
  if (!confirm('确定删除这次考试的成绩？')) return;
  try {
    const r = await fetch(`/api/exam/${id}`, { method: 'DELETE' });
    if (!r.ok) throw new Error();
  } catch { showToast('删除失败，请重试'); return; }
  renderExamList();
}

function fmtDiff(n) {
  if (n === null || n === undefined) return '<span style="color:var(--text-2)">—</span>';
  if (n > 0) return `<span style="color:var(--ok);font-weight:600">↑${n}</span>`;
  if (n < 0) return `<span style="color:var(--danger);font-weight:600">↓${Math.abs(n)}</span>`;
  return '<span style="color:var(--text-2)">→0</span>';
}

async function showExamDetail(id) {
  const el = document.getElementById('examContent');
  el.innerHTML = '<div style="text-align:center;color:var(--text-2);padding:20px">加载中...</div>';
  try {
    const resp = await fetch(`/api/exam/${id}`);
    const exam = await resp.json();
    if (!resp.ok) throw new Error(exam.error || '加载失败');
    document.getElementById('examModalTitle').textContent = exam.name;
    const a = exam.analysis;

    // 各科均分 + 分数段分布（CSS 条形）
    const subjectHtml = exam.subjects.map(sub => {
      const s = a.subjects[sub] || { mean: null, bands: [0, 0, 0, 0, 0] };
      const total = s.bands.reduce((x, y) => x + y, 0);
      const segs = s.bands.map((n, i) => {
        const pct = total ? (n / total * 100) : 0;
        return `<div class="band-seg band-c${i}" style="width:${pct}%" title="${BAND_LABELS[i]}：${n}人"></div>`;
      }).join('');
      const legend = s.bands.map((n, i) => `<span class="band-t${i}">${BAND_LABELS[i]} ${n}</span>`).join(' · ');
      return `<div class="exam-subject-card">
        <div style="display:flex;justify-content:space-between;align-items:baseline">
          <span style="font-size:15px;font-weight:600">${escapeHtml(sub)}</span>
          <span style="font-size:13px;color:var(--text-2)">均分 <b style="color:var(--primary)">${s.mean === null ? '—' : s.mean}</b></span>
        </div>
        <div class="band-bar">${segs || '<div class="band-seg" style="width:100%;background:var(--line)"></div>'}</div>
        <div style="font-size:11px;margin-top:4px">${total ? legend : '<span style="color:var(--text-2)">本科目无人有分</span>'}</div>
      </div>`;
    }).join('');

    // 学生表：名次/姓名/总分/各科(分差)/对比上次/短板
    const subCols = exam.subjects.map(sub => `<th>${escapeHtml(sub)}</th>`).join('');
    const rows = a.students.map(st => {
      const subCells = exam.subjects.map(sub => {
        const v = (exam.scores[st.name] || {})[sub];
        if (v === undefined || v === null) return '<td style="color:var(--text-2)">缺考</td>';
        const d = st.vsPrev && st.vsPrev.subjects[sub];
        return `<td>${v}${d !== undefined ? `<div style="font-size:10px">${fmtDiff(d)}</div>` : ''}</td>`;
      }).join('');
      let vsCell;
      if (!st.vsPrev) vsCell = '<td><span style="color:var(--text-2)">首次</span></td>';
      else if (st.vsPrev.prevAbsent) vsCell = '<td><span style="color:var(--warn)">上次缺考</span></td>';
      // 两次考试科目不一样时总分不可比（比如 7 科的中考 vs 只有数学的周测）。
      // 服务端这时会给 total: null —— 绝不能把它当数字显示，否则会出现「-515.5」这种假暴跌。
      else if (st.vsPrev.total === null || st.vsPrev.total === undefined) {
        vsCell = '<td><span style="color:var(--text-2)" title="两次考试科目不同，总分不可比；单科分差仍可参考">科目不同</span></td>';
      }
      else vsCell = `<td>${fmtDiff(st.vsPrev.total)}</td>`;
      const weakCell = st.weak ? `<td><span style="color:var(--danger);font-weight:600">${escapeHtml(st.weak)}</span></td>` : '<td style="color:var(--text-2)">—</td>';
      return `<tr><td>${st.rank}</td><td style="font-weight:600;white-space:nowrap">${escapeHtml(st.name)}</td><td>${st.total}</td>${subCells}${vsCell}${weakCell}</tr>`;
    }).join('');

    const prevLabel = a.prevExam
      ? `对比上次：${escapeHtml(a.prevExam.name)}（${a.prevExam.date}）`
      : '首次考试，无进退步对比';

    el.innerHTML = `
      <button class="back-btn" onclick="renderExamList()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="15 18 9 12 15 6"/></svg> 返回列表</button>
      <div style="font-size:13px;color:var(--text-2);margin-bottom:10px">${exam.date} · ${prevLabel}</div>
      ${subjectHtml}
      <div style="overflow-x:auto;margin-top:6px">
        <table class="exam-table">
          <thead><tr><th>名次</th><th>姓名</th><th>总分</th>${subCols}<th>对比上次</th><th>短板</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  } catch (e) {
    el.innerHTML = `<div style="text-align:center;color:var(--danger);padding:20px">${escapeHtml(e.message || '加载失败')}</div>`;
  }
}

// ===== 批量生成评语（第四轮新增：前端循环调现有 POST /api/comment，不开新端点，间隔 200ms 防限流） =====
let batchCommentRunning = false;
let batchFailedNames = [];

function closeBatchComment() {
  if (batchCommentRunning) { alert('批量生成进行中，完成后再关闭'); return; }
  document.getElementById('batchCommentModal').classList.remove('show');
}

async function startBatchComment() {
  if (batchCommentRunning) { alert('批量生成正在进行中，请等待完成'); return; }
  let students;
  try {
    students = await (await fetch('/api/students')).json();
  } catch { alert('加载学生列表失败，请重试'); return; }
  // 服务端 /api/students 只回 commentCount，不把评语正文塞进列表接口。
  // 老服务端没有这个字段时退回看 comments 数组，避免前后端版本不一致时误判成「都没评语」。
  const hasComment = s => (typeof s.commentCount === 'number'
    ? s.commentCount > 0
    : (Array.isArray(s.comments) && s.comments.length > 0));
  const pending = students.filter(s => !hasComment(s));
  if (!pending.length) { alert('全班都已有评语，无需批量生成。想重新生成请到学生详情页单独操作。'); return; }
  if (!confirm(`将为全班生成学期评语（口吻：期末正式）。\n跳过已有评语的学生，预计生成 ${pending.length} 人。\n过程较长，期间请勿关闭页面。继续？`)) return;
  await runBatchComment(students.map(s => s.name));
}

async function runBatchComment(names) {
  batchCommentRunning = true;
  batchFailedNames = [];
  const content = document.getElementById('batchCommentContent');
  document.getElementById('batchCommentModal').classList.add('show');
  let generated = 0, skipped = 0;
  const progress = (action, i, name) => {
    content.innerHTML = `<div style="font-size:14px;color:var(--text);margin-bottom:8px">正在${action} ${i + 1}/${names.length}：${escapeHtml(name)}</div>
      <div style="font-size:13px;color:var(--text-2)">已生成 ${generated} · 跳过 ${skipped} · 失败 ${batchFailedNames.length}</div>`;
  };
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    try {
      progress('检查', i, name);
      const detail = await (await fetch('/api/student/' + encodeURIComponent(name))).json();
      const comments = detail.profile && detail.profile.comments;
      if (Array.isArray(comments) && comments.length) { skipped++; continue; }
      progress('生成', i, name);
      const resp = await fetch('/api/comment', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, tone: 'formal' })
      });
      if (!resp.ok) batchFailedNames.push(name);
      else generated++;
    } catch { batchFailedNames.push(name); }
    if (i < names.length - 1) await new Promise(r => setTimeout(r, 200));
  }
  batchCommentRunning = false;
  const failHtml = batchFailedNames.length
    ? `<div style="margin-top:10px;color:var(--danger);font-size:14px">失败：${batchFailedNames.map(escapeHtml).join('、')}</div>
       <button onclick="retryBatchComment()" style="margin-top:10px;width:100%;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:12px;background:var(--warn);color:var(--card);border:none;border-radius:12px;font-size:15px;cursor:pointer;font-family:inherit"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>重试失败项</button>`
    : '';
  content.innerHTML = `<div style="font-size:15px;font-weight:600;margin-bottom:6px">完成：生成 ${generated} 人、跳过 ${skipped} 人、失败 ${batchFailedNames.length} 人</div>${failHtml}
    <button onclick="closeBatchComment()" style="margin-top:10px;width:100%;padding:12px;background:var(--bg);color:var(--primary);border:none;border-radius:12px;font-size:15px;cursor:pointer;font-family:inherit">关闭</button>`;
  loadStudents();
}

async function retryBatchComment() {
  if (batchCommentRunning || !batchFailedNames.length) return;
  await runBatchComment(batchFailedNames.slice());
}

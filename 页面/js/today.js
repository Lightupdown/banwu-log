// >>> 页面/js/today.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Today Page =====
async function loadToday() {
  const now = new Date();
  document.getElementById('todayDate').textContent = `${now.getMonth()+1}月${now.getDate()}日`;
  document.getElementById('todayWeekday').textContent = ['周日','周一','周二','周三','周四','周五','周六'][now.getDay()];

  try {
    const resp = await fetch('/api/today');
    const data = await resp.json();
    document.getElementById('todayClass').textContent = data.classInfo?.name || '点击右上角设置班级';

    // 节假日倒计时（原先这里显示高考倒计时 —— 高一离高考太远，改成下一个假期）
    loadHolidayCountdown();

    // 今日课程
    loadTimetable();

    // Birthday
    if (data.birthdays?.length) {
      document.getElementById('birthdayBanner').classList.add('show');
      document.getElementById('birthdayText').textContent =
        `今天是 ${data.birthdays.join('、')} 的生日，记得送上一句祝福`;
    } else {
      document.getElementById('birthdayBanner').classList.remove('show');
    }

    // Warnings
    const warnEl = document.getElementById('todayWarnings');
    if (data.warnings?.length) {
      warnEl.style.display = 'block';
      warnEl.innerHTML = data.warnings.map(w =>
        `<strong>${escapeHtml(w.studentName)}</strong> 累计扣分 ${Math.abs(w.totalPoints)}，已达预警阈值，建议约谈跟进`
      ).join('<br>');
    } else { warnEl.style.display = 'none'; }

    // Stats (including weekly)
    document.getElementById('statTodayRecords').textContent = data.stats?.todayRecords ?? '-';
    document.getElementById('statRosterCount').textContent = data.stats?.rosterCount ?? '-';
    // Weekly stats: count records from this week (周一起算)
    try {
      const allResp = await fetch('/api/records');
      const allRecords = await allResp.json();
      const weekStart = new Date(now);
      weekStart.setDate(now.getDate() - (now.getDay() + 6) % 7);
      weekStart.setHours(0,0,0,0);
      const weekRecords = allRecords.filter(r => new Date(r.time) >= weekStart).length;
      document.getElementById('statWeekRecords').textContent = weekRecords;
    } catch { document.getElementById('statWeekRecords').textContent = '-'; }

    // Todos —— 必须用全量接口，不能用 data.todos（/api/today 只回未完成的子集，
    // 而保存是整体覆盖写入，会删掉已完成的待办）。详见 daily.js 里的同处注释。
    // 渲染统一走 daily.js 的 loadTodos（以前这里另有一套 renderTodayTodos，
    // 两套都往 #todayTodoList 里画、共用 todosData，谁后跑谁生效 —— 已合并）。
    loadTodos(await (await fetch('/api/todos')).json());
  } catch {
    document.getElementById('todayClass').textContent = '加载失败';
  }
}

// ===== 节假日倒计时 =====
// 日期表来自 /api/holidays（内置表 + 配置/节假日.json 里老师自加的寒暑假等）。
// 「下一个是哪个」在**前端**算：用手机本地日期，跨零点不用重开页面也能对。
const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function daysUntil(dateStr) {
  const target = new Date(dateStr + 'T00:00:00');
  const todayMid = new Date(); todayMid.setHours(0, 0, 0, 0);
  return Math.round((target - todayMid) / 86400000);
}

async function loadHolidayCountdown() {
  const card = document.getElementById('holidayCard');
  if (!card) return;
  let holidays = [];
  try {
    holidays = (await (await fetch('/api/holidays')).json())?.holidays || [];
  } catch { card.style.display = 'none'; return; }

  // 今天算「就是今天」，所以要保留 days >= 0 的；再按日期排序
  const upcoming = holidays
    .map(h => ({ ...h, days: daysUntil(h.date) }))
    .filter(h => h.days >= 0)
    .sort((a, b) => a.days - b.days);

  if (!upcoming.length) { card.style.display = 'none'; return; }

  const next = upcoming[0];
  const after = upcoming.find(h => h.date !== next.date);
  const d = new Date(next.date + 'T00:00:00');
  const dateLabel = `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_CN[d.getDay()]}`;

  card.style.display = 'block';
  document.getElementById('holidayLabel').textContent = next.days === 0 ? '今天就是' : `距离${next.name}`;
  document.getElementById('holidayDays').textContent = next.days === 0 ? next.name : `${next.days} 天`;
  document.getElementById('holidaySub').textContent = after
    ? `${dateLabel} · 再下一个是${after.name}（${after.days} 天后）`
    : dateLabel;
}

// ===== 今日课程（课程表） =====
// 数据有两种形态：week 是周课表（键为 getDay()，1=周一），有它就按今天星期几自动取那一行；
// 没有就退回 periods（手填的今日课程）。编辑时写回对应的那一处。
let timetablePeriods = [];
let timetableWeek = {};
let timetableEditingWeek = false;

function periodLabel(p) {
  return p.label || `第${p.period}节`;
}

async function loadTimetable() {
  try {
    const resp = await fetch('/api/timetable');
    const data = await resp.json();
    timetableWeek = data.week || {};
    // 有周课表就一律以周课表为准（周末没有对应行 = 今天没课），
    // 不能再退回 periods —— 否则周末会把上一届手填的旧课表显示出来。
    const hasWeek = Object.keys(timetableWeek).length > 0;
    timetableEditingWeek = hasWeek;
    const todayRow = hasWeek ? (timetableWeek[String(new Date().getDay())] || []) : (data.periods || []);
    timetablePeriods = todayRow.slice().sort((a, b) => (a.period || 0) - (b.period || 0));
    renderTodayCourses();
  } catch {
    document.getElementById('todayCourses').innerHTML = '<div style="color:var(--text-2);text-align:center;padding:12px">加载失败</div>';
  }
}
function renderTodayCourses() {
  const el = document.getElementById('todayCourses');
  if (!timetablePeriods.length) {
    const msg = Object.keys(timetableWeek).length ? '今天是周末，没有课' : '暂无课程';
    el.innerHTML = `<div style="color:var(--text-2);text-align:center;padding:12px">${msg}</div>`;
    return;
  }
  el.innerHTML = timetablePeriods.map(p => {
    const extra = p.teacher ? ` · ${escapeHtml(p.teacher)}` : (p.className ? ` · ${escapeHtml(p.className)}` : '');
    return `<div style="display:flex;align-items:center;background:var(--card);border-radius:12px;padding:10px 12px;margin-bottom:6px;box-shadow:0 1px 2px rgba(0,0,0,0.04)">
      <span style="font-size:12px;color:var(--text-2);margin-right:10px;flex-shrink:0">${periodLabel(p)}</span>
      <span style="flex:1;font-size:15px">${escapeHtml(p.subject || '')}${extra}</span>
    </div>`;
  }).join('');
}
function showTimetable() {
  document.getElementById('timetableModal').classList.add('show');
  document.getElementById('timetableResult').innerHTML = '';
  document.getElementById('ttPeriod').value = '';
  document.getElementById('ttSubject').value = '';
  document.getElementById('ttClass').value = '';
  renderTimetableRows();
}
function closeTimetable() { document.getElementById('timetableModal').classList.remove('show'); }
function renderTimetableRows() {
  const el = document.getElementById('timetableRows');
  const rows = timetablePeriods.slice().sort((a, b) => (a.period || 0) - (b.period || 0));
  if (!rows.length) { el.innerHTML = '<div style="color:var(--text-2);text-align:center;padding:12px">暂无课程</div>'; return; }
  el.innerHTML = rows.map((p, i) => `
    <div style="display:flex;align-items:center;gap:6px;background:var(--bg);border-radius:10px;padding:8px 10px;margin-bottom:6px">
      <span style="font-size:12px;color:var(--text-2);width:46px;flex-shrink:0">${periodLabel(p)}</span>
      <span style="flex:1;font-size:14px">${escapeHtml(p.subject || '')}${p.className ? ` <span style="color:var(--text-2);font-size:12px">· ${escapeHtml(p.className)}</span>` : ''}</span>
      <button onclick="removeTimetableRow(${i})" style="background:none;border:none;color:var(--danger);font-size:14px;cursor:pointer;font-family:inherit">✕</button>
    </div>`).join('');
}
function addTimetableRow() {
  const period = parseInt(document.getElementById('ttPeriod').value) || 0;
  const subject = document.getElementById('ttSubject').value.trim();
  if (!period || !subject) { document.getElementById('timetableResult').innerHTML = '<span style="color:var(--danger)">请填写节次和科目</span>'; return; }
  const cls = document.getElementById('ttClass').value.trim();
  timetablePeriods.push({ period, subject, className: cls });
  document.getElementById('ttPeriod').value = '';
  document.getElementById('ttSubject').value = '';
  document.getElementById('ttClass').value = '';
  renderTimetableRows();
}
function removeTimetableRow(i) {
  const sorted = timetablePeriods.slice().sort((a, b) => (a.period || 0) - (b.period || 0));
  const target = sorted[i];
  const idx = timetablePeriods.indexOf(target);
  if (idx !== -1) timetablePeriods.splice(idx, 1);
  renderTimetableRows();
}
async function saveTimetable() {
  const el = document.getElementById('timetableResult');
  el.innerHTML = '<span style="color:var(--text-2)">保存中...</span>';
  try {
    // 有周课表就只改「今天这一行」，其余几天原样带回去，别把整张表覆盖掉
    const body = timetableEditingWeek
      ? { week: { ...timetableWeek, [String(new Date().getDay())]: timetablePeriods } }
      : { periods: timetablePeriods };
    const _r = await fetch('/api/timetable', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!_r.ok) throw new Error();
    el.innerHTML = '<span style="color:var(--ok)">已保存</span>';
    setTimeout(closeTimetable, 600);
    loadTimetable();
  } catch { el.innerHTML = '<span style="color:var(--danger)">保存失败</span>'; }
}

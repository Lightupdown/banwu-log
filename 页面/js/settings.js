// >>> 页面/js/settings.js — 从 index.html 原样拆分，勿调整加载顺序 <<<
// ===== Settings Data =====
async function loadStats() {
  try {
    const resp = await fetch('/api/stats');
    const stats = await resp.json();
    document.getElementById('rosterCountHint').textContent = `${stats.rosterCount} 人`;
    document.getElementById('settingsClassName').textContent = stats.rosterCount > 0 ? '已配置' : '未设置';
  } catch {}
}

// ===== Class Info =====
// 读取成功前禁止保存：否则读取失败时表单是空的，一点保存就把服务端的班级名
// 覆盖成空值（POST /api/class-info 是合并写入，空串会把原值盖掉）。原先这里是空 catch。
let classInfoLoaded = false;

function showClassInfoEdit() {
  classInfoLoaded = false;
  document.getElementById('classInfoModal').classList.add('show');
  fetch('/api/class-info')
    .then(r => { if (!r.ok) throw new Error(); return r.json(); })
    .then(data => {
      document.getElementById('classInfoName').value = data.name || '';
      document.getElementById('classInfoGrade').value = data.grade || '';
      classInfoLoaded = true;
    })
    .catch(() => showToast('读取班级信息失败，已禁止保存以免覆盖原数据'));
}
function closeClassInfoModal() { document.getElementById('classInfoModal').classList.remove('show'); }
async function saveClassInfo() {
  if (!classInfoLoaded) { showToast('班级信息未读取成功，不能保存'); return; }
  const data = {
    name: document.getElementById('classInfoName').value.trim(),
    grade: document.getElementById('classInfoGrade').value.trim(),
  };
  try {
    const r = await fetch('/api/class-info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    if (!r.ok) throw new Error();
    closeClassInfoModal();
    loadToday();
    loadSettingsData();
  } catch {
    showToast('保存失败，请重试'); // 原先失败也照样关弹窗、提示像成功了
  }
}

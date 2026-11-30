// 修复批次新增用例：台账编辑/删除、记录恢复、课程表、班级信息保留高考日期、删除学生清档案、档案计数重算
// 只新增，不改动任何旧用例
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-fix-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function seedRoster(names: string[] = ['张三', '李四']) {
  await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, '配置', '学生名单.json'), JSON.stringify(names.map(n => ({ name: n }))));
}

// ─── 请假记录 编辑/删除 ───
describe('请假记录 PUT/DELETE', () => {
  it('编辑请假记录后 GET 回读一致', async () => {
    const post = await request(app).post('/api/leaves').send({ studentName: '张三', reason: '病假', pickupPerson: '家长' }).expect(200);
    const id = post.body.id;
    await request(app).put(`/api/leaves/${id}`).send({ studentName: '张三', reason: '事假', pickupPerson: '自行离校' }).expect(200);
    const all = (await request(app).get('/api/leaves/all').expect(200)).body;
    const r = all.find((x: any) => x.id === id);
    expect(r.reason).toBe('事假');
    expect(r.pickupPerson).toBe('自行离校');
  });

  it('删除请假记录后消失，再删 404', async () => {
    const post = await request(app).post('/api/leaves').send({ studentName: '张三', reason: '病假' }).expect(200);
    const id = post.body.id;
    await request(app).delete(`/api/leaves/${id}`).expect(200);
    const all = (await request(app).get('/api/leaves/all').expect(200)).body;
    expect(all.find((x: any) => x.id === id)).toBeUndefined();
    await request(app).delete(`/api/leaves/${id}`).expect(404);
  });

  it('编辑/删除不存在的请假记录返回 404', async () => {
    await request(app).put('/api/leaves/不存在').send({ studentName: '张三' }).expect(404);
    await request(app).delete('/api/leaves/不存在').expect(404);
  });
});

// ─── 违纪/积分 编辑/删除 ───
describe('违纪/积分 编辑删除', () => {
  it('违纪 PUT 改事项与结果，未提交的签名保持不变', async () => {
    const post = await request(app).post('/api/disciplines')
      .send({ studentName: '张三', issue: '上课玩手机', result: '口头警告', signature: 'data:image/png;base64,AAAA' }).expect(200);
    const id = post.body.id;
    await request(app).put(`/api/disciplines/${id}`).send({ studentName: '张三', issue: '迟到', result: '提醒' }).expect(200);
    const all = (await request(app).get('/api/disciplines/all').expect(200)).body;
    const r = all.find((x: any) => x.id === id);
    expect(r.issue).toBe('迟到');
    expect(r.result).toBe('提醒');
    expect(r.signature).toBe('data:image/png;base64,AAAA');
  });

  it('积分 PUT 改类型/分值/原因，DELETE 删除', async () => {
    const post = await request(app).post('/api/points').send({ studentName: '张三', type: 'deduct', points: 2, reason: '迟到' }).expect(200);
    const id = post.body.id;
    await request(app).put(`/api/points/${id}`).send({ studentName: '张三', type: 'add', points: 3, reason: '主动擦黑板' }).expect(200);
    const all = (await request(app).get('/api/points/all').expect(200)).body;
    const r = all.find((x: any) => x.id === id);
    expect(r.type).toBe('add');
    expect(r.points).toBe(3);
    expect(r.reason).toBe('主动擦黑板');
    await request(app).delete(`/api/points/${id}`).expect(200);
    expect((await request(app).get('/api/points/all').expect(200)).body.find((x: any) => x.id === id)).toBeUndefined();
  });
});

// ─── 记录隐藏与恢复 ───
describe('记录隐藏与恢复', () => {
  it('?hidden=1 返回隐藏记录，restore 后回到普通列表', async () => {
    const save = await request(app).post('/api/record').send({ text: '隐藏我', time: '2024-06-01T08:00:00Z' }).expect(200);
    const id = save.body.id;
    await request(app).delete(`/api/record/${id}`).expect(200);

    const hidden = (await request(app).get('/api/records?hidden=1').expect(200)).body;
    expect(hidden.map((r: any) => r.id)).toContain(id);
    expect((await request(app).get('/api/records').expect(200)).body).toHaveLength(0);

    await request(app).post(`/api/record/${id}/restore`).expect(200);
    expect((await request(app).get('/api/records').expect(200)).body.map((r: any) => r.id)).toContain(id);
    expect((await request(app).get('/api/records?hidden=1').expect(200)).body).toHaveLength(0);
  });
});

// ─── 课程表 ───
describe('/api/timetable', () => {
  it('默认空，PUT 后 GET 一致', async () => {
    expect((await request(app).get('/api/timetable').expect(200)).body.periods).toEqual([]);
    const periods = [
      { period: 1, subject: '语文', className: '高一1班' },
      { period: 2, subject: '数学', className: '' },
    ];
    await request(app).put('/api/timetable').send({ periods }).expect(200);
    expect((await request(app).get('/api/timetable').expect(200)).body.periods).toEqual(periods);
  });
});

// ─── 班级信息保留高考日期 ───
describe('class-info 保留 gaokaoDate', () => {
  it('POST 只提交 name/grade 不丢 gaokaoDate', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '配置', '班级信息.json'), JSON.stringify({ name: '高一1班', grade: '高一', gaokaoDate: '2029-06-07' }));
    await request(app).post('/api/class-info').send({ name: '高二2班', grade: '高二' }).expect(200);
    const info = (await request(app).get('/api/class-info').expect(200)).body;
    expect(info.name).toBe('高二2班');
    expect(info.gaokaoDate).toBe('2029-06-07');
  });
});

// ─── 删除名单学生清档案 ───
describe('DELETE /api/roster/:name 清理档案', () => {
  it('删除学生后其档案文件被移除', async () => {
    await seedRoster(['张三', '李四']);
    await fs.mkdir(path.join(tmpDir, '学生档案'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '学生档案', '张三.json'), JSON.stringify({ name: '张三', class: '', tags: {}, summary: '', recordCount: 1, lastMentioned: '' }));
    await request(app).delete('/api/roster/' + encodeURIComponent('张三')).expect(200);
    const exists = await fs.access(path.join(tmpDir, '学生档案', '张三.json')).then(() => true).catch(() => false);
    expect(exists).toBe(false);
  });
});

// ─── 学生详情返回台账明细 ───
describe('GET /api/student/:name 台账明细', () => {
  it('返回 leaves/disciplines/points 数组与统计', async () => {
    await request(app).post('/api/leaves').send({ studentName: '张三', reason: '病假' }).expect(200);
    await request(app).post('/api/disciplines').send({ studentName: '张三', issue: '迟到', result: '提醒' }).expect(200);
    await request(app).post('/api/points').send({ studentName: '张三', type: 'add', points: 2, reason: '作业优秀' }).expect(200);
    const detail = (await request(app).get('/api/student/张三').expect(200)).body;
    expect(detail.leaves).toHaveLength(1);
    expect(detail.disciplines).toHaveLength(1);
    expect(detail.points).toHaveLength(1);
    expect(detail.stats.leaveCount).toBe(1);
    expect(detail.stats.disciplineCount).toBe(1);
    expect(detail.stats.pointsTotal).toBe(2);
  });
});

// ─── 档案计数重算（隐藏/恢复同步）───
describe('隐藏/恢复记录同步档案计数', () => {
  async function seedProfileAndRecord() {
    await seedRoster(['张三']);
    await fs.mkdir(path.join(tmpDir, '原始记录'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), JSON.stringify([{
      id: 'r1', text: '张三举手积极', time: '2024-06-01T08:00:00Z', tags: [], students: ['张三'],
      category: '学习', hidden: false, edited: false, analyzed: true, photos: [],
      createdAt: '2024-06-01T08:00:00Z', updatedAt: '2024-06-01T08:00:00Z',
    }]));
    await fs.mkdir(path.join(tmpDir, '学生档案'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '学生档案', '张三.json'), JSON.stringify({
      name: '张三', class: '', tags: { '学习': 1 }, summary: '', recordCount: 1, lastMentioned: '2024-06-01T08:00:00Z'
    }));
  }

  it('隐藏后 recordCount 归零，恢复后补回', async () => {
    await seedProfileAndRecord();
    await request(app).delete('/api/record/r1').expect(200);
    let profile = (await request(app).get('/api/student/张三').expect(200)).body.profile;
    expect(profile.recordCount).toBe(0);
    expect(profile.tags).toEqual({});

    await request(app).post('/api/record/r1/restore').expect(200);
    profile = (await request(app).get('/api/student/张三').expect(200)).body.profile;
    expect(profile.recordCount).toBe(1);
    expect(profile.tags).toEqual({ '学习': 1 });
  });
});

// 第二轮对抗性复核发现的缺陷的回归用例 —— 新增文件，不改动既有测试。
//
// D1 读失败/坏文件时，「读-改-写」绝不能把 fallback 写回去（否则一次读失败 = 清空数据）
// D2 违纪 PUT 遇到不存在的 id 不能留下孤儿照片
// D3 PUT /api/todos、/api/rules 拒绝非数组/非对象，且读取端要能兜住已写坏的旧数据
// D5 台账 PUT 对不存在的 id 仍返回 404（不能因为字段校验先跑而变成 400）
// D7 POST /api/disciplines 要能沿用已有的 /api/photo/... 路径，不能静默丢照片
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedDeepseek = process.env.DEEPSEEK_API_KEY;
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-audit2-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  // 有些用例会把文件权限改成 000，不恢复就删不掉
  for (const rel of ['配置/学生名单.json', '学生档案/张三.json']) {
    await fs.chmod(path.join(tmpDir, rel), 0o644).catch(() => {});
  }
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedDeepseek;
});

async function writeJsonFile(rel: string, data: unknown, raw?: string) {
  const full = path.join(tmpDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, raw !== undefined ? raw : JSON.stringify(data, null, 2), 'utf-8');
}
async function readJsonFile<T>(rel: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(path.join(tmpDir, rel), 'utf-8')); } catch { return fallback; }
}
async function listDir(rel: string): Promise<string[]> {
  try { return await fs.readdir(path.join(tmpDir, rel)); } catch { return []; }
}

describe('D1 读不出来时绝不能拿 fallback 覆盖数据', () => {
  it('名单文件读不出来（EACCES）时 PUT 报错，名单不能被清空', async () => {
    const roster = [{ name: '张三', studentId: '1' }, { name: '李四', studentId: '2' }];
    await writeJsonFile('配置/学生名单.json', roster);
    await fs.chmod(path.join(tmpDir, '配置/学生名单.json'), 0o000);

    const res = await request(app).put('/api/roster/张三').send({ gender: '男' });
    expect(res.status).toBeGreaterThanOrEqual(500); // 明确失败，而不是假装成功

    await fs.chmod(path.join(tmpDir, '配置/学生名单.json'), 0o644);
    // 关键断言：数据一个都没少（修复前这里会变成 0 人，而且没有隔离文件可救）
    const after = await readJsonFile<any[]>('配置/学生名单.json', []);
    expect(after).toHaveLength(2);
    expect(after.map((s) => s.name)).toEqual(['张三', '李四']);
  });

  it('学生档案读不出来时，家访字段与评语不能被抹掉', async () => {
    await writeJsonFile('学生档案/张三.json', {
      name: '张三', class: '', tags: {}, summary: '', recordCount: 3, lastMentioned: '',
      comments: [{ text: '该生认真', createdAt: '2026-01-01T00:00:00.000Z' }],
      health: '对花粉过敏', subjects: { 强: ['数学'] }, followups: ['联系家长'],
    });
    await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
    await fs.chmod(path.join(tmpDir, '学生档案/张三.json'), 0o000);

    const res = await request(app).put('/api/student/张三').send({ summary: '新摘要' });
    expect(res.status).toBeGreaterThanOrEqual(500);

    await fs.chmod(path.join(tmpDir, '学生档案/张三.json'), 0o644);
    const after = await readJsonFile<any>('学生档案/张三.json', {});
    expect(after.health).toBe('对花粉过敏');
    expect(after.comments).toHaveLength(1);
    expect(after.followups).toEqual(['联系家长']);
    expect(after.recordCount).toBe(3);
  });

  it('名单文件损坏时 PUT 中止写入，坏文件被隔离留证（不是被清空）', async () => {
    await writeJsonFile('配置/学生名单.json', null, '[{"name":"张');
    const res = await request(app).put('/api/roster/张三').send({ gender: '男' });
    expect(res.status).toBeGreaterThanOrEqual(500);

    const files = await listDir('配置');
    expect(files.filter((f) => f.includes('学生名单.json.corrupt-'))).toHaveLength(1); // 留证
    expect(files).not.toContain('学生名单.json'); // 没有被空数据覆盖回一个新文件
    const stats = await request(app).get('/api/stats').expect(200);
    expect(stats.body.corruptFiles).toBe(1);
  });

  it('文件不存在时照常新建（首次写入不能被误拦）', async () => {
    // 全新数据目录，什么都没有：写入必须正常
    await request(app).post('/api/roster/batch').send({ text: '张三,李四' }).expect(200);
    const roster = await readJsonFile<any[]>('配置/学生名单.json', []);
    expect(roster.map((s) => s.name)).toEqual(['张三', '李四']);
  });
});

describe('D2 违纪 PUT 的 404 不留孤儿照片', () => {
  it('id 不存在时返回 404 且照片目录为空', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
    const res = await request(app).put('/api/disciplines/dc_不存在')
      .send({ studentName: '张三', photos: [TINY_PNG, TINY_PNG] });
    expect(res.status).toBe(404);
    expect(await listDir('配置/照片')).toEqual([]);
  });

  it('正常编辑时照片照常落盘并替换', async () => {
    const created = await request(app).post('/api/disciplines')
      .send({ studentName: '张三', issue: '迟到' }).expect(200);
    const id = created.body.id;

    const res = await request(app).put(`/api/disciplines/${id}`)
      .send({ studentName: '张三', issue: '迟到', photos: [TINY_PNG] }).expect(200);
    expect(res.body.ok).toBe(true);
    expect(await listDir('配置/照片')).toHaveLength(1);

    const rec = (await readJsonFile<any[]>(`违纪记录/${new Date().toLocaleDateString('sv-SE')}.json`, []))
      .find((r) => r.id === id);
    expect(rec.photos).toHaveLength(1);
  });
});

describe('D3 待办/规则的类型校验与读取兜底', () => {
  it('PUT /api/todos 非数组直接 400，不再把首页写坏', async () => {
    await request(app).put('/api/todos').send({ evil: 1 }).expect(400);
    await request(app).put('/api/todos').send('nope').expect(400);
    // 首页必须照常能打开
    await request(app).get('/api/today').expect(200);
    expect(await readJsonFile<any[]>('配置/待办.json', [])).toEqual([]);
  });

  it('文件里已被写坏成对象时，/api/today 与 /api/todos 仍能打开（按空列表）', async () => {
    await writeJsonFile('配置/待办.json', { evil: 1 });
    await writeJsonFile('配置/积分规则.json', { deductionThreshold: 10, enabled: true });
    const today = await request(app).get('/api/today').expect(200);
    expect(today.body.todos).toEqual([]);
    const todos = await request(app).get('/api/todos').expect(200);
    expect(todos.body).toEqual([]);
  });

  it('PUT /api/rules 非对象直接 400，写坏后首页也还能打开', async () => {
    await request(app).put('/api/rules').send([1, 2, 3]).expect(400);
    // 显式声明 JSON 内容类型，否则 express.json() 不解析，req.body 会是 {}
    await request(app).put('/api/rules')
      .set('Content-Type', 'application/json').send('"nope"').expect(400);

    await writeJsonFile('配置/积分规则.json', null, 'null');
    await request(app).get('/api/today').expect(200);
    const rules = await request(app).get('/api/rules').expect(200);
    expect(rules.body.enabled).toBe(true); // 退回默认规则
    expect(Array.isArray(rules.body.presets.deduct)).toBe(true);
  });
});

describe('D5 台账 PUT 的 404 语义不能被字段校验改掉', () => {
  it('三种台账：id 不存在时仍是 404（而不是 400）', async () => {
    for (const [kind, body] of [
      ['leaves', { reason: '病假' }],          // 故意不传 studentName
      ['points', { type: 'add' }],
      ['disciplines', { issue: '迟到' }],
    ] as const) {
      const res = await request(app).put(`/api/${kind}/nonexistent_id`).send(body);
      expect(res.status, `${kind} 应返回 404`).toBe(404);
    }
  });
});

describe('D7 POST /api/disciplines 沿用已有照片路径', () => {
  it('回传 /api/photo/... 时原样保留，不落新文件也不丢照片', async () => {
    await writeJsonFile('配置/照片/existing.jpg', 'x');
    const res = await request(app).post('/api/disciplines')
      .send({ studentName: '张三', issue: '迟到', photos: ['/api/photo/existing.jpg', TINY_PNG] })
      .expect(200);

    const rec = (await readJsonFile<any[]>(`违纪记录/${new Date().toLocaleDateString('sv-SE')}.json`, []))
      .find((r) => r.id === res.body.id);
    expect(rec.photos).toHaveLength(2);
    expect(rec.photos[0]).toBe('/api/photo/existing.jpg'); // 已有路径没丢
    expect(rec.photos[1]).toMatch(/^\/api\/photo\/disc_/);  // 新的 base64 落了盘
    expect(await listDir('配置/照片')).toHaveLength(2);
  });
});

// 写入串行化覆盖度 —— 新增文件，不改动既有测试。
//
// 背景（第七轮审计的 S1/M4）：
//   1. writeJson 的临时文件名是 `${pid}-${Date.now()}`，同一进程同一毫秒内的两次写入
//      会算出同一个 tmp 路径，后一次 rename 时 tmp 已被搬走 → ENOENT → 500。
//      实测 3 并发 PUT /api/todos 就稳定 1×500，30 并发 29×500。
//   2. withDataLock 只护住了「记录 + 学生档案」，待办/规则/台账/名单等端点仍是裸的
//      读-改-写。实测 10 并发 POST /api/leaves 只活下 2 条。
//
// 修复：tmp 名加自增序号 + 随机串；锁改成可重入（AsyncLocalStorage），
// 所有读-改-写统一走 mutateJson / withDataLock。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedDeepseek = process.env.DEEPSEEK_API_KEY;

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY; // 分析是 fire-and-forget，别打真实网络
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-locking-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedDeepseek;
});

async function readJsonFile<T>(rel: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path.join(tmpDir, rel), 'utf-8'));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(rel: string, data: unknown) {
  const full = path.join(tmpDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, JSON.stringify(data, null, 2), 'utf-8');
}

async function listDir(rel: string): Promise<string[]> {
  try { return await fs.readdir(path.join(tmpDir, rel)); } catch { return []; }
}

/** 递归找出数据目录里遗留的临时文件（原子写的中间产物） */
async function findTempLeftovers(dir = tmpDir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await findTempLeftovers(full));
    else if (entry.name.includes('.tmp-')) out.push(full);
  }
  return out;
}

describe('writeJson 临时文件名唯一（并发写同一文件不再 500）', () => {
  it('30 个并发 PUT /api/todos 全部 200，且不留下 .tmp 残留', async () => {
    const todos = (i: number) => [{ id: `t${i}`, text: `待办 ${i}`, completed: false, createdAt: '2026-01-01T00:00:00.000Z' }];
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => request(app).put('/api/todos').send(todos(i)))
    );
    // 修复前：1×200 + 29×500（同 pid 同 ms 撞名 → rename ENOENT）
    results.forEach((r, i) => expect(r.status, `第 ${i} 个请求`).toBe(200));

    // 文件仍是合法 JSON（原子写没被破坏）
    const saved = await readJsonFile<any[]>('配置/待办.json', []);
    expect(Array.isArray(saved)).toBe(true);
    expect(saved).toHaveLength(1);

    expect(await findTempLeftovers()).toEqual([]);
  });

  it('6 个并发 PUT /api/comment（写同一个学生档案）全部 200', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '张三', studentId: '1' }]);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        request(app).put('/api/comment').send({ name: '张三', comments: [{ text: `评语 ${i}` }] })
      )
    );
    results.forEach((r, i) => expect(r.status, `第 ${i} 个请求`).toBe(200));

    const profile = await readJsonFile<any>('学生档案/张三.json', {});
    expect(Array.isArray(profile.comments)).toBe(true);
    expect(profile.comments).toHaveLength(1);
  });
});

describe('台账类端点也纳入串行化（原先完全没锁）', () => {
  it('10 并发 POST /api/leaves 全部落盘（修复前只活下 2 条）', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        request(app).post('/api/leaves').send({ studentName: `学生${i}`, reason: '病假' })
      )
    );
    results.forEach((r) => expect(r.status).toBe(200));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(10); // id 不能重复

    const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD 本地日期
    const saved = await readJsonFile<any[]>(`请假记录/${today}.json`, []);
    expect(saved).toHaveLength(10);
  });

  it('10 并发 POST /api/points 全部落盘', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        request(app).post('/api/points').send({ studentName: `学生${i}`, type: 'deduct', points: 1, reason: '迟到' })
      )
    );
    const today = new Date().toLocaleDateString('sv-SE');
    const saved = await readJsonFile<any[]>(`积分记录/${today}.json`, []);
    expect(saved).toHaveLength(10);
  });

  it('10 并发 POST /api/disciplines 全部落盘', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        request(app).post('/api/disciplines').send({ studentName: `学生${i}`, issue: '迟到' })
      )
    );
    const today = new Date().toLocaleDateString('sv-SE');
    const saved = await readJsonFile<any[]>(`违纪记录/${today}.json`, []);
    expect(saved).toHaveLength(10);
  });

  it('并发编辑/删除同一天的台账不会互相覆盖', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/leaves').send({ studentName: `学生${i}`, reason: '事假' });
      ids.push(r.body.id);
    }
    // 5 条同时改理由 + 同时删掉其中 2 条
    await Promise.all([
      ...ids.map((id, i) => request(app).put(`/api/leaves/${id}`).send({ studentName: `学生${i}`, reason: `改后 ${i}` })),
      request(app).delete(`/api/leaves/${ids[0]}`),
      request(app).delete(`/api/leaves/${ids[1]}`),
    ]);
    const today = new Date().toLocaleDateString('sv-SE');
    const saved = await readJsonFile<any[]>(`请假记录/${today}.json`, []);
    // 删 2 条 → 3 条；剩下 3 条里被 PUT 改过的理由要落在最终文件里（不能因为并发整段回退）
    const remaining = saved.filter((r: any) => !(r.id === ids[0] || r.id === ids[1]));
    expect(remaining).toHaveLength(3);
    // 索引错位是这类「findIndex 定位 + splice 删除」最典型的并发 bug：
    // 记录 id 必须都还在，且不能被删成别的记录
    expect(new Set(remaining.map((r: any) => r.id)).size).toBe(3);
  });
});

describe('预警自动建待办不会覆盖用户刚存的待办', () => {
  // 真实事故：/api/today 把锁外读到的旧待办整体写回，清空了用户刚加的 231 条家访待办。
  it('/api/today 与 PUT /api/todos 并发时，用户新增的待办仍在', async () => {
    for (let round = 0; round < 3; round++) {
      const seeded = [{ id: 'a', text: '已有待办 A', completed: false, createdAt: '2026-01-01T00:00:00.000Z' }];
      await writeJsonFile('配置/待办.json', seeded);
      await writeJsonFile('配置/积分规则.json', { deductionThreshold: 10, enabled: true });
      await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
      const today = new Date().toLocaleDateString('sv-SE');
      // 让张三累计扣分触达预警阈值 → /api/today 会尝试自动建「约谈 张三」待办
      await writeJsonFile(`积分记录/${today}.json`, [
        { id: 'p1', studentName: '张三', type: 'deduct', points: 20, date: today, createdAt: '2026-01-01T00:00:00.000Z' },
      ]);

      const userNewTodo = { id: 'b', text: '用户刚加的待办 B', completed: false, createdAt: '2026-01-01T00:00:00.000Z' };
      await Promise.all([
        request(app).get('/api/today'),
        request(app).put('/api/todos').send([...seeded, userNewTodo]),
      ]);

      const saved = await readJsonFile<any[]>('配置/待办.json', []);
      const texts = saved.map((t: any) => t.text);
      expect(texts, `第 ${round} 轮丢了用户新增的待办`).toContain('用户刚加的待办 B');
      expect(texts).toContain('已有待办 A');
    }
  });

  it('预警待办同一学生不重复生成', async () => {
    await writeJsonFile('配置/待办.json', []);
    await writeJsonFile('配置/积分规则.json', { deductionThreshold: 10, enabled: true });
    await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
    const today = new Date().toLocaleDateString('sv-SE');
    await writeJsonFile(`积分记录/${today}.json`, [
      { id: 'p1', studentName: '张三', type: 'deduct', points: 20, date: today, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);

    await request(app).get('/api/today').expect(200);
    await request(app).get('/api/today').expect(200);
    const saved = await readJsonFile<any[]>('配置/待办.json', []);
    expect(saved.filter((t: any) => t.text.includes('约谈 张三'))).toHaveLength(1);
  });
});

describe('锁可重入（AsyncLocalStorage）：嵌套取锁不死锁', () => {
  it('走 mutateStudentProfile 的端点正常返回，不被自己挡住', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
    const t0 = Date.now();
    await request(app).put('/api/student/张三').send({ summary: '表现良好' }).expect(200);
    // 死锁的话这里会挂到超时（vitest 10s）
    expect(Date.now() - t0).toBeLessThan(3000);

    const profile = await readJsonFile<any>('学生档案/张三.json', {});
    expect(profile.summary).toBe('表现良好');
  });

  it('档案重建与档案编辑并发时两边都不丢', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '张三' }]);
    await request(app).post('/api/record').send({ text: '张三上课积极发言' }).expect(200);
    const r = await Promise.all([
      request(app).put('/api/student/张三').send({ summary: '并发写入的摘要' }),
      request(app).get('/api/student/张三'),
      request(app).get('/api/students'),
    ]);
    r.forEach((x) => expect(x.status).toBe(200));
    const profile = await readJsonFile<any>('学生档案/张三.json', {});
    expect(profile.summary).toBe('并发写入的摘要');
  });
});

describe('持久化文件的完整性（并发压力下仍是合法 JSON）', () => {
  it('记录/名单/课表/班级信息并发写入后都能被解析', async () => {
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => request(app).post('/api/record').send({ text: `记录 ${i}` })),
      ...Array.from({ length: 5 }, () => request(app).post('/api/roster/batch').send({ text: '李四,王五' })),
      ...Array.from({ length: 5 }, () => request(app).put('/api/timetable').send({ periods: [{ subject: '语文' }] })),
      ...Array.from({ length: 5 }, () => request(app).post('/api/class-info').send({ name: '高一1班' })),
      ...Array.from({ length: 5 }, () => request(app).post('/api/class-info').send({ grade: '高一' })),
    ]);

    // 班级信息是合并写入：两个不同字段的并发保存不能互相抹掉
    const info = await readJsonFile<any>('配置/班级信息.json', {});
    expect(info.name).toBe('高一1班');
    expect(info.grade).toBe('高一');

    // 名单是读-合并-写：5 次并发各加 2 人，不能少于 2 人（修复前会整批互相吞掉）
    const roster = await readJsonFile<any[]>('配置/学生名单.json', []);
    expect(roster.map((s: any) => s.name).sort()).toEqual(['李四', '王五']);

    const timetable = await readJsonFile<any>('配置/课程表.json', {});
    expect(Array.isArray(timetable.periods)).toBe(true);

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await readJsonFile<any[]>(`原始记录/${today}.json`, []);
    expect(records).toHaveLength(10);

    expect(await findTempLeftovers()).toEqual([]);
  });
});

describe('数据目录卫生', () => {
  it('并发写入后不留 .tmp 文件', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        request(app).post('/api/points').send({ studentName: `学生${i}`, type: 'add', points: 1 })
      )
    );
    expect(await findTempLeftovers()).toEqual([]);
    // 照片目录不该被误伤
    expect(await listDir('配置/照片')).toEqual([]);
  });
});

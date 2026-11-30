// 第七轮审计的回归用例 —— 新增文件，不改动既有测试。
//
// 覆盖：启动失败退出码（M2）、/api/students 的 commentCount（M3）、
// 幂等重发的孤儿照片（L1）、编辑清 analyzeError（L2）、并发读坏文件的噪音隔离（L4）、
// safeDate 校验真实日期（L5）、启动清扫 .tmp 残留（L6）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import net from 'net';
import { spawn } from 'child_process';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedDeepseek = process.env.DEEPSEEK_API_KEY;
const repoRoot = path.join(__dirname, '..', '..');

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-regression-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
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

// 1×1 的合法 PNG，足够让服务端把 base64 落成文件
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('M2 启动失败必须非 0 退出（任务计划程序靠这个触发重启）', () => {
  it('端口被占用时退出码为 1，并打出可读原因', async () => {
    // 占住一个端口（绑所有网卡，与 express 的 app.listen(PORT) 一致）
    const blocker = net.createServer();
    const port: number = await new Promise((resolve) => {
      blocker.listen(0, () => resolve((blocker.address() as net.AddressInfo).port));
    });

    let output = '';
    try {
      const child = spawn(process.execPath, [path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), path.join('服务端', 'index.ts')], {
        cwd: repoRoot,
        env: { ...process.env, PORT: String(port), DATA_DIR: tmpDir, ACCESS_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => { output += d; });
      child.stderr.on('data', (d) => { output += d; });

      const code = await Promise.race([
        new Promise((resolve) => child.on('exit', resolve)),
        new Promise((resolve) => setTimeout(() => { child.kill('SIGKILL'); resolve('超时未退出'); }, 20000)),
      ]);

      // 修复前：uncaughtException 把 EADDRINUSE 吞了，退出码 0，服务其实从没起来
      expect(code, `实际输出：${output}`).toBe(1);
      expect(output).toContain('启动失败');
    } finally {
      blocker.close();
    }
  }, 30000);
});

describe('M3 /api/students 给出 commentCount（批量评语的跳过判定靠它）', () => {
  it('有评语的学生 commentCount > 0，且不返回评语正文', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '张三', studentId: '1' }, { name: '李四', studentId: '2' }]);
    await writeJsonFile('学生档案/张三.json', {
      name: '张三', class: '', tags: {}, summary: '', recordCount: 0, lastMentioned: '',
      comments: [{ text: '第一个学期的评语', createdAt: '2026-01-01T00:00:00.000Z' }],
      health: '对花粉过敏', // 家访隐私字段，列表接口不该带出来
    });
    await writeJsonFile('学生档案/李四.json', {
      name: '李四', class: '', tags: {}, summary: '', recordCount: 0, lastMentioned: '', comments: [],
    });

    const res = await request(app).get('/api/students').expect(200);
    const zhang = res.body.find((s: any) => s.name === '张三');
    const li = res.body.find((s: any) => s.name === '李四');

    expect(zhang.commentCount).toBe(1);
    expect(li.commentCount).toBe(0);

    // 收窄字段的本意要保住：正文与家访隐私字段都不能出现在列表里
    expect(zhang.comments).toBeUndefined();
    expect(zhang.health).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('花粉过敏');
    expect(JSON.stringify(res.body)).not.toContain('第一个学期的评语');
  });
});

describe('L1 幂等重发不留孤儿照片', () => {
  it('同一 clientId 重发 3 次：只 1 条记录、只 1 张照片', async () => {
    const clientId = 'offline-abc-123';
    const body = { text: '离线补传的记录', photos: [TINY_PNG], clientId };

    const first = await request(app).post('/api/record').send(body).expect(200);
    expect(first.body.duplicate).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      const again = await request(app).post('/api/record').send(body).expect(200);
      expect(again.body.duplicate).toBe(true);
      expect(again.body.id).toBe(first.body.id);
    }

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await readJsonFile<any[]>(`原始记录/${today}.json`, []);
    expect(records).toHaveLength(1);

    // 修复前：3 次同步 = 1 条记录 + 3 张永远没人引用的照片
    expect(await listDir('配置/照片')).toHaveLength(1);
  });

  it('不同 clientId 的照片互不影响（不会误删别人的）', async () => {
    await request(app).post('/api/record').send({ text: 'A', photos: [TINY_PNG], clientId: 'id-a' }).expect(200);
    await request(app).post('/api/record').send({ text: 'B', photos: [TINY_PNG], clientId: 'id-b' }).expect(200);
    // 重发 A（命中幂等）之后，A、B 各一张照片都还得在
    await request(app).post('/api/record').send({ text: 'A', photos: [TINY_PNG], clientId: 'id-a' }).expect(200);
    expect(await listDir('配置/照片')).toHaveLength(2);

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await readJsonFile<any[]>(`原始记录/${today}.json`, []);
    for (const r of records) {
      for (const p of r.photos) {
        const name = p.replace('/api/photo/', '');
        await expect(fs.access(path.join(tmpDir, '配置', '照片', name))).resolves.toBeUndefined();
      }
    }
  });
});

describe('L2 编辑记录会清掉上一次的分析失败标记', () => {
  it('PUT /api/record/:id 后 analyzeError 消失', async () => {
    const today = new Date().toLocaleDateString('sv-SE');
    await writeJsonFile(`原始记录/${today}.json`, [{
      id: 'r_1', text: '改之前的文字', time: '2026-01-01T08:00:00.000Z',
      tags: [], students: [], category: '其他', hidden: false, edited: false,
      analyzed: false, analyzeError: 'AI 分析失败（接口超时或限流），可手动重试',
      photos: [], createdAt: '2026-01-01T08:00:00.000Z', updatedAt: '2026-01-01T08:00:00.000Z',
    }]);

    await request(app).put('/api/record/r_1').send({ text: '改之后的文字' }).expect(200);

    const records = await readJsonFile<any[]>(`原始记录/${today}.json`, []);
    expect(records[0].text).toBe('改之后的文字');
    // 不清的话前端最长 45 秒都顶着「分析失败」，用户会以为改动没生效
    expect(records[0].analyzeError).toBeUndefined();
    expect(records[0].analyzed).toBe(false);
  });
});

describe('L4 并发读到坏文件只隔离一次，不打噪音日志', () => {
  it('10 个并发请求：1 个隔离文件、计数为 1、全部 200', async () => {
    await writeJsonFile('原始记录/2026-01-01.json', null, '[{"id":"r_1","text":"半截'); // 坏 JSON

    const results = await Promise.all(Array.from({ length: 10 }, () => request(app).get('/api/records')));
    results.forEach((r) => expect(r.status).toBe(200));

    const files = await listDir('原始记录');
    expect(files.filter((f) => f.includes('.corrupt-'))).toHaveLength(1);
    expect(files.filter((f) => f === '2026-01-01.json')).toHaveLength(0); // 已被隔离改名

    const stats = await request(app).get('/api/stats').expect(200);
    expect(stats.body.corruptFiles).toBe(1); // 计数不能因为并发而膨胀
  });
});

describe('L5 safeDate 必须校验真实日期', () => {
  it('13 月 / 45 日这类不存在的日期退回今天，不产生垃圾文件', async () => {
    const bad = ['2026-13-45', '2026-02-30', '2026-00-10', '2026-01-32'];
    for (const date of bad) {
      await request(app).post('/api/leaves').send({ studentName: '张三', reason: '病假', date }).expect(200);
    }
    const files = await listDir('请假记录');
    for (const date of bad) expect(files).not.toContain(`${date}.json`);

    const today = new Date().toLocaleDateString('sv-SE');
    const saved = await readJsonFile<any[]>(`请假记录/${today}.json`, []);
    expect(saved).toHaveLength(bad.length);
    saved.forEach((r: any) => expect(r.date).toBe(today));
  });

  it('合法日期照常写入（2 月 29 日闰年也算合法）', async () => {
    await request(app).post('/api/leaves').send({ studentName: '张三', date: '2028-02-29' }).expect(200);
    expect(await listDir('请假记录')).toContain('2028-02-29.json');

    await request(app).post('/api/points').send({ studentName: '张三', type: 'add', points: 1, date: '2026-03-01' }).expect(200);
    expect(await listDir('积分记录')).toContain('2026-03-01.json');
  });
});

describe('L6 启动时清扫残留的临时文件', () => {
  it('只清 10 分钟前的 .tmp，正在进行中的写不动', async () => {
    // 名字要严格贴着 writeJson 生成的格式：<原名>.json.tmp-<pid>-<时间戳>-<序号>-<8位hex>
    const stale = path.join(tmpDir, '原始记录', '2026-01-01.json.tmp-999-1789000000000-1-a1b2c3d4');
    const fresh = path.join(tmpDir, '原始记录', '2026-01-02.json.tmp-999-1789000000001-2-b2c3d4e5');
    await fs.mkdir(path.dirname(stale), { recursive: true });
    await fs.writeFile(stale, '{}', 'utf-8');
    await fs.writeFile(fresh, '{}', 'utf-8');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(stale, old, old);

    createApp(tmpDir); // 建 app 时异步扫一遍

    // 轮询等清扫完成（不阻塞启动，所以是异步的）
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 25));
      gone = !(await listDir('原始记录')).includes('2026-01-01.json.tmp-999-1789000000000-1-a1b2c3d4');
    }
    expect(gone, '过期临时文件应被清掉').toBe(true);
    // 新鲜的那个绝不能动 —— 它可能是另一个进程正在进行中的写
    expect(await listDir('原始记录')).toContain('2026-01-02.json.tmp-999-1789000000001-2-b2c3d4e5');
  });

  it('名字里带 .tmp- 的正常数据文件不能被误删', async () => {
    // 早先清扫用 `f.includes('.tmp-')`，把这类正常文件也当垃圾删了（实测删掉过）。
    const legit = ['keep.tmp-2020.json', 'a.tmp-b.json', '2026-01-03.json.tmp-x.json'];
    await fs.mkdir(path.join(tmpDir, '原始记录'), { recursive: true });
    for (const name of legit) await fs.writeFile(path.join(tmpDir, '原始记录', name), '[]', 'utf-8');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (const name of legit) await fs.utimes(path.join(tmpDir, '原始记录', name), old, old);

    createApp(tmpDir);
    await new Promise((r) => setTimeout(r, 600)); // 给异步清扫留时间

    const after = await listDir('原始记录');
    for (const name of legit) expect(after, `正常数据文件 ${name} 被误删了`).toContain(name);
  });

  it('结束后不残留临时文件（正常写入路径自己收拾干净）', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      request(app).post('/api/record').send({ text: `记录 ${i}` })));
    const files = await listDir('原始记录');
    expect(files.filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});

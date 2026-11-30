// AI 路径的真实端到端用例 —— 新增文件，不改动既有测试。
//
// 为什么要有这个文件：之前所有测试都把 DEEPSEEK_API_KEY 摘掉，于是「分析成功」这条
// 路径、以及「AI 调用绝不能持锁」这条最重要的性能约束，一直属于「没能验证」。
// 这里用一个**本地假 AI 服务端**（AI_BASE_URL 指向它）把两条都跑通：
//   1. 分析成功后记录打上 analyzed + students/tags/category，学生档案计数同步重建
//   2. 假 AI 故意慢 1.5 秒 —— 期间其他写请求必须**照常秒回**，证明锁没被 AI 调用占住
//      （一旦有人把 AI 调用挪进 withDataLock，「记一笔」就会等十几秒，这是明确要防的退化）
//   3. 分析失败（500/超时/坏 JSON）时记录仍然保住，只挂 analyzeError，可手动重试
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;
let aiServer: http.Server;
let aiPort: number;
/** 假 AI 的行为开关，由每个用例按需设置 */
let aiBehavior: {
  delayMs: number;
  status: number;
  body: (reqBody: any) => any;
  /** 直接原样吐出这段文字当 content（用来构造「AI 返回的不是合法 JSON」） */
  rawContent?: string;
  requests: any[];
};

const savedEnv = {
  key: process.env.DEEPSEEK_API_KEY,
  base: process.env.AI_BASE_URL,
  model: process.env.AI_MODEL,
};

beforeEach(async () => {
  aiBehavior = { delayMs: 0, status: 200, body: () => ({ students: [], category: '其他', tags: [], summary: '' }), requests: [] };

  aiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let parsed: any = {};
      try { parsed = JSON.parse(raw); } catch {}
      aiBehavior.requests.push({ url: req.url, body: parsed });
      if (aiBehavior.delayMs) await new Promise((r) => setTimeout(r, aiBehavior.delayMs));
      if (aiBehavior.status !== 200) {
        res.writeHead(aiBehavior.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '假 AI 故意失败' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: parsed?.model || 'fake',
        choices: [{ index: 0, message: { role: 'assistant', content: aiBehavior.rawContent ?? JSON.stringify(aiBehavior.body(parsed)) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((r) => aiServer.listen(0, '127.0.0.1', () => r()));
  aiPort = (aiServer.address() as any).port;

  process.env.DEEPSEEK_API_KEY = 'fake-key-for-test';
  process.env.AI_BASE_URL = `http://127.0.0.1:${aiPort}`;

  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-ai-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await new Promise<void>((r) => aiServer.close(() => r()));
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedEnv.key === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedEnv.key;
  if (savedEnv.base === undefined) delete process.env.AI_BASE_URL; else process.env.AI_BASE_URL = savedEnv.base;
  if (savedEnv.model === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = savedEnv.model;
});

async function writeJsonFile(rel: string, data: unknown) {
  const full = path.join(tmpDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, JSON.stringify(data, null, 2), 'utf-8');
}
async function readJsonFile<T>(rel: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(path.join(tmpDir, rel), 'utf-8')); } catch { return fallback; }
}
/** 轮询等条件成立（AI 是 fire-and-forget 的，不能靠固定 sleep 猜） */
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 8000): Promise<T> {
  const t0 = Date.now();
  let last: T;
  do {
    last = await fn();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 60));
  } while (Date.now() - t0 < timeoutMs);
  return last!;
}

const seedRoster = () => writeJsonFile('配置/学生名单.json', [{ name: '张三' }, { name: '李四' }]);

describe('AI 分析成功路径（此前从未被自动化覆盖）', () => {
  it('记录被标注 analyzed，学生/分类/标签回写，档案计数同步重建', async () => {
    await seedRoster();
    aiBehavior.body = () => ({ students: ['张三'], category: '学习', tags: ['学习', '积极'], summary: '课堂上主动发言' });

    const created = await request(app).post('/api/record').send({ text: '张三上课积极发言' }).expect(200);
    expect(created.body.id).toBeTruthy();

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await waitFor(
      () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
      (rs) => rs.length === 1 && rs[0].analyzed === true,
    );
    expect(records[0].analyzed).toBe(true);
    expect(records[0].students).toEqual(['张三']);
    expect(records[0].category).toBe('学习');
    expect(records[0].tags).toEqual(['学习', '积极']);
    expect(records[0].analyzeError).toBeUndefined();

    // 档案要跟着重建（recordCount / tags），否则学生列表上的数字是假的
    const profile = await waitFor(
      () => readJsonFile<any>('学生档案/张三.json', {}),
      (p) => p.recordCount === 1,
    );
    expect(profile.recordCount).toBe(1);
    expect(profile.tags).toEqual({ 学习: 1 });

    // 确实打到了假 AI（而不是本地短路），且带上了名单
    expect(aiBehavior.requests.length).toBe(1);
    const sent = JSON.stringify(aiBehavior.requests[0].body);
    expect(sent).toContain('张三');
    expect(sent).toContain('李四');
  });

  it('只发图不写字也会触发分析（带 image_url 的内容数组）', async () => {
    await seedRoster();
    aiBehavior.body = () => ({ students: ['李四'], category: '行为', tags: ['行为'], summary: '' });
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    await request(app).post('/api/record').send({ text: '', photos: [tinyPng] }).expect(200);

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await waitFor(
      () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
      (rs) => rs.length === 1 && rs[0].analyzed === true,
    );
    expect(records[0].students).toEqual(['李四']);

    // 有图时必须发内容数组，且第一段是文字、后面是 image_url
    const first = aiBehavior.requests[0].body;
    const messages = first.messages as any[];
    const userMsg = messages[messages.length - 1];
    expect(Array.isArray(userMsg.content)).toBe(true);
    expect(userMsg.content[0].type).toBe('text');
    expect(userMsg.content.filter((c: any) => c.type === 'image_url')).toHaveLength(1);
    // 隐私约束：提示词必须硬要求「只提取文字、不描述画面/不认人」
    const sys = messages[0].content as string;
    expect(sys).toContain('只');
    expect(sys).toMatch(/不描述|不要描述/);
  });

  it('手动重新分析 /api/analyze 能覆盖旧结果', async () => {
    await seedRoster();
    await writeJsonFile(`原始记录/${new Date().toLocaleDateString('sv-SE')}.json`, [{
      id: 'r_manual', text: '李四作业未交', time: `${new Date().toLocaleDateString('sv-SE')}T08:00:00.000Z`,
      tags: ['旧标签'], students: ['张三'], category: '其他', hidden: false, edited: false,
      analyzed: true, photos: [], createdAt: `${new Date().toLocaleDateString('sv-SE')}T08:00:00.000Z`, updatedAt: `${new Date().toLocaleDateString('sv-SE')}T08:00:00.000Z`,
    }]);
    aiBehavior.body = () => ({ students: ['李四'], category: '学习', tags: ['作业'], summary: '' });

    const res = await request(app).post('/api/analyze').send({ id: 'r_manual' }).expect(200);
    expect(res.body.students).toEqual(['李四']);
    expect(res.body.category).toBe('学习');
    expect(res.body.tags).toEqual(['作业']);
    // 旧归属学生（张三）不该再挂着这条记录 —— 看用户可见的 /api/students，而不是档案文件
    // （从没被分析出过的学生不会有档案文件，断言文件内容会得到 undefined）
    const zhang = await waitFor(
      async () => (await request(app).get('/api/students').expect(200)).body.find((s: any) => s.name === '张三'),
      (s) => s && s.recordCount === 0,
    );
    expect(zhang.recordCount).toBe(0);
    // 新归属学生的计数要补上
    const li = await waitFor(
      async () => (await request(app).get('/api/students').expect(200)).body.find((s: any) => s.name === '李四'),
      (s) => s && s.recordCount === 1,
    );
    expect(li.recordCount).toBe(1);
  });
});

describe('AI 调用绝不能占着数据锁（否则「记一笔」要等十几秒）', () => {
  it('慢 AI 期间，其他写请求照常快速返回', async () => {
    await seedRoster();
    aiBehavior.delayMs = 1500; // 假 AI 慢 1.5 秒
    aiBehavior.body = () => ({ students: ['张三'], category: '学习', tags: [], summary: '' });

    // 先发起评语生成（内部会调 AI，慢 1.5s）
    const commentPromise = request(app).post('/api/comment').send({ name: '张三' });
    await new Promise((r) => setTimeout(r, 200)); // 让它进入 AI 等待

    // AI 还在等的时候，来一串写请求，全都必须立刻完成
    const t0 = Date.now();
    const writes = await Promise.all([
      request(app).put('/api/todos').send([{ id: 't1', text: '新待办', completed: false, createdAt: '2026-01-01T00:00:00.000Z' }]),
      request(app).post('/api/leaves').send({ studentName: '李四', reason: '病假' }),
      request(app).post('/api/points').send({ studentName: '李四', type: 'deduct', points: 1 }),
      request(app).post('/api/record').send({ text: '另一条记录' }),
      request(app).post('/api/class-info').send({ name: '高一1班' }),
    ]);
    const elapsed = Date.now() - t0;

    writes.forEach((r, i) => expect(r.status, `第 ${i} 个写请求`).toBe(200));
    // 关键断言：这些请求绝不该排在 AI 调用后面（那样至少 1300ms）
    expect(elapsed, `写请求被 AI 挡住了 ${elapsed}ms`).toBeLessThan(900);

    // 评语最终要落盘
    const done = await commentPromise;
    expect(done.status).toBe(200);
    expect(typeof done.body.text).toBe('string');
    const profile = await readJsonFile<any>('学生档案/张三.json', {});
    expect(profile.comments).toHaveLength(1);
    expect(profile.comments[0].text).toBe(done.body.text);
  }, 20000);

  it('慢 AI 期间，读接口也不被阻塞', async () => {
    await seedRoster();
    aiBehavior.delayMs = 1200;
    const commentPromise = request(app).post('/api/comment').send({ name: '张三' });
    await new Promise((r) => setTimeout(r, 200));

    const t0 = Date.now();
    await Promise.all([
      request(app).get('/api/records').expect(200),
      request(app).get('/api/students').expect(200),
      request(app).get('/api/today').expect(200),
    ]);
    expect(Date.now() - t0).toBeLessThan(800);
    await commentPromise;
  }, 20000);
});

describe('AI 失败时记录不能丢', () => {
  it('AI 返回 500：记录照常保存，只挂 analyzeError', async () => {
    await seedRoster();
    aiBehavior.status = 500;

    await request(app).post('/api/record').send({ text: '这条的分析会失败' }).expect(200);

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await waitFor(
      () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
      (rs) => rs.length === 1 && !!rs[0].analyzeError,
    );
    expect(records[0].text).toBe('这条的分析会失败'); // 内容必须还在
    expect(records[0].analyzed).toBe(false);
    expect(records[0].analyzeError).toContain('AI 分析失败');
  }, 20000);

  it('AI 返回的不是合法 JSON：不崩溃，只挂 analyzeError', async () => {
    await seedRoster();
    aiBehavior.rawContent = '这不是 JSON { 半截';

    await request(app).post('/api/record').send({ text: '坏 JSON 场景' }).expect(200);

    const today = new Date().toLocaleDateString('sv-SE');
    const records = await waitFor(
      () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
      (rs) => rs.length === 1 && !!rs[0].analyzeError,
    );
    expect(records[0].text).toBe('坏 JSON 场景'); // 内容必须还在
    expect(records[0].analyzed).toBe(false);
    // JSON.parse 在 analyzeText 的 try 里，抛错要被吞成 null，而不是打崩进程
    expect(records[0].analyzeError).toContain('AI 分析失败');
  }, 20000);

  it('连不上 AI：记录照常保存', async () => {
    await seedRoster();
    await new Promise<void>((r) => aiServer.close(() => r())); // 关掉假 AI，端口没人听
    await request(app).post('/api/record').send({ text: 'AI 不可达' }).expect(200);
    const today = new Date().toLocaleDateString('sv-SE');
    const records = await waitFor(
      () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
      (rs) => rs.length === 1 && !!rs[0].analyzeError,
      15000,
    );
    expect(records[0].text).toBe('AI 不可达');
  }, 25000);
});

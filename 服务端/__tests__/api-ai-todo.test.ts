// AI 自动待办 —— 新增文件，不改动既有测试。
//
// 设计要点（都是「做不好就会烦人」的地方，逐条守住）：
//   1. AI 说需要 → 生成一条，带 source:'ai' + fromRecord + reason
//   2. 重新分析**不产生第二条**，只更新文本
//   3. 老师删掉后重新分析**不复活**（尊重他的选择）
//   4. 已有高度相似的未完成待办 → 认领它，不重复堆
//   5. AI 返回畸形 todo（字符串/数字/缺 text）→ 当「不需要」，不写脏数据
//   6. 总开关关掉 → 完全不碰待办文件
//   7. AI 未配置 / 分析失败 → 一条待办都不生成
//   8. students 返回成字符串时不能变成「逐字符学生」（顺带修的健壮性问题）
//
// 用本地假 AI 服务端驱动（AI_BASE_URL），不依赖真实 DeepSeek。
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
let aiBehavior: { payload: any; requests: any[] };

const savedEnv = {
  key: process.env.DEEPSEEK_API_KEY,
  base: process.env.AI_BASE_URL,
  model: process.env.AI_MODEL,
};

beforeEach(async () => {
  aiBehavior = { payload: {}, requests: [] };
  aiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let parsed: any = {};
      try { parsed = JSON.parse(raw); } catch {}
      aiBehavior.requests.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', created: 0, model: 'fake',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(aiBehavior.payload) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((r) => aiServer.listen(0, '127.0.0.1', () => r()));
  process.env.DEEPSEEK_API_KEY = 'fake-key';
  process.env.AI_BASE_URL = `http://127.0.0.1:${(aiServer.address() as any).port}`;

  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-aitodo-'));
  app = createApp(tmpDir);
  await writeJsonFile('配置/学生名单.json', [{ name: '陈小美' }, { name: '王小雨' }]);
});

afterEach(async () => {
  await new Promise<void>((r) => aiServer.close(() => r()));
  // 分析是 fire-and-forget 的，可能还有一次写盘落在删除之后 —— 重试几次，别让清理把测试搞挂
  for (let i = 0; i < 6; i++) {
    try { await fs.rm(tmpDir, { recursive: true, force: true }); break; }
    catch { await new Promise((r) => setTimeout(r, 120)); }
  }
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
const readTodos = () => readJsonFile<any[]>('配置/待办.json', []);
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
const analyzed = () => waitFor(readTodos, () => true, 200); // 只是给下面用的小工具占位
/** 等到记录被分析完（或超时），再断言待办 */
async function postRecordAndSettle(text: string) {
  await request(app).post('/api/record').send({ text }).expect(200);
  const today = new Date().toLocaleDateString('sv-SE');
  return waitFor(
    () => readJsonFile<any[]>(`原始记录/${today}.json`, []),
    // 注意要等**全部**记录都分析完：只看 rs[0] 的话，同一测试里 post 第二条时会立刻返回
    (rs) => rs.length > 0 && rs.every((r) => r.analyzed === true || !!r.analyzeError),
  );
}
void analyzed;

describe('AI 建议生成待办', () => {
  it('AI 说需要 → 生成一条带 AI 标记的待办，并记在记录上', async () => {
    aiBehavior.payload = {
      students: ['陈小美'], category: '学生谈话', tags: ['选科'], summary: '选科困扰',
      todo: { needed: true, text: '找陈小美聊选科', reason: '她说自信心不足' },
    };
    const recs = await postRecordAndSettle('陈小美想选文科，但妈妈希望理科，自信心不强');
    expect(recs[0].todoId).toBeTruthy();

    const todos = await readTodos();
    expect(todos).toHaveLength(1);
    expect(todos[0].text).toBe('找陈小美聊选科');
    expect(todos[0].source).toBe('ai');
    expect(todos[0].reason).toBe('她说自信心不足');
    expect(todos[0].completed).toBe(false);
    expect(todos[0].fromRecord).toBe(recs[0].id);
    expect(todos[0].id).toBe(recs[0].todoId); // 记录上记的就是这条
  });

  it('AI 说不需要（todo=null）→ 一条待办都不生成', async () => {
    aiBehavior.payload = { students: [], category: '其他', tags: [], summary: '例行', todo: null };
    const recs = await postRecordAndSettle('英语课代表确定为赵小婷、周小天');
    expect(recs[0].analyzed).toBe(true);
    expect(recs[0].todoId).toBeUndefined();
    expect(await readTodos()).toHaveLength(0);
  });

  it('AI 没给 todo 字段（老格式）→ 不生成，也不报错', async () => {
    aiBehavior.payload = { students: [], category: '其他', tags: [], summary: '例行' };
    await postRecordAndSettle('今天班会讲了交通安全');
    expect(await readTodos()).toHaveLength(0);
  });

  it('提示词里带了待办判断口径（从严）', async () => {
    aiBehavior.payload = { students: [], category: '其他', tags: [], summary: '', todo: null };
    await postRecordAndSettle('测试');
    const sys = String(aiBehavior.requests[0]?.messages?.[0]?.content || '');
    expect(sys).toContain('todo');
    expect(sys).toMatch(/宁可漏|从严/);
    expect(sys).toContain('已经处理完');
  });
});

describe('幂等：重新分析不重复生成', () => {
  it('连续两次分析同一条 → 只有一条待办；文本跟随 AI 更新', async () => {
    aiBehavior.payload = {
      students: ['陈小美'], category: '学生谈话', tags: [], summary: '',
      todo: { needed: true, text: '找陈小美聊选科', reason: '自信心不足' },
    };
    const recs = await postRecordAndSettle('陈小美选科的事');
    const id = recs[0].id;

    // 第二次分析：AI 把措辞改了
    aiBehavior.payload.todo = { needed: true, text: '找陈小美聊选科与心态', reason: '自信心不足' };
    await request(app).post('/api/analyze').send({ id }).expect(200);

    const todos = await readTodos();
    expect(todos, '重新分析不该多出一条').toHaveLength(1);
    expect(todos[0].text).toBe('找陈小美聊选科与心态');
  });

  it('编辑记录触发重新分析 → 仍然只有一条待办', async () => {
    aiBehavior.payload = {
      students: ['王小雨'], category: '学习', tags: [], summary: '',
      todo: { needed: true, text: '找王小雨聊聊周测', reason: '考得比较差' },
    };
    const recs = await postRecordAndSettle('王小雨数学周测考得比较差');
    const id = recs[0].id;

    await request(app).put(`/api/record/${id}`).send({ text: '王小雨数学周测考得比较差，心情低落' }).expect(200);
    await waitFor(readTodos, (ts) => ts.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(await readTodos()).toHaveLength(1);
  });

  it('老师删掉待办后重新分析 → 不复活（尊重他的选择）', async () => {
    aiBehavior.payload = {
      students: ['王小雨'], category: '学习', tags: [], summary: '',
      todo: { needed: true, text: '找王小雨聊聊周测', reason: '' },
    };
    const recs = await postRecordAndSettle('王小雨周测考得差');
    const id = recs[0].id;

    // 老师手动删掉这条待办（前端就是这么做的：整体回写）
    await request(app).put('/api/todos').send([]).expect(200);
    expect(await readTodos()).toHaveLength(0);

    await request(app).post('/api/analyze').send({ id }).expect(200);
    expect(await readTodos(), '不该把老师删掉的待办又建回来').toHaveLength(0);
  });

  it('已有相似的未完成待办 → 认领它，不重复堆（且认领后不再重复判断）', async () => {
    await writeJsonFile('配置/待办.json', [
      { id: 'td_manual', text: '找陈小美聊选科的问题', completed: false, createdAt: '2026-09-01T00:00:00.000Z' },
    ]);
    aiBehavior.payload = {
      students: ['陈小美'], category: '学生谈话', tags: [], summary: '',
      todo: { needed: true, text: '找陈小美聊选科', reason: '自信心不足' },
    };
    const recs = await postRecordAndSettle('陈小美选科');

    const todos = await readTodos();
    expect(todos, '不该多出第二条').toHaveLength(1);
    expect(todos[0].id).toBe('td_manual');       // 认领的是已有那条
    expect(recs[0].todoId).toBe('td_manual');
  });

  it('已完成的相似待办不算重复（新发生的事该有新待办）', async () => {
    await writeJsonFile('配置/待办.json', [
      { id: 'td_old', text: '找陈小美聊选科', completed: true, createdAt: '2026-08-01T00:00:00.000Z', completedAt: '2026-08-02T00:00:00.000Z' },
    ]);
    aiBehavior.payload = {
      students: ['陈小美'], category: '学生谈话', tags: [], summary: '',
      todo: { needed: true, text: '找陈小美聊选科', reason: '' },
    };
    await postRecordAndSettle('陈小美选科又变了');
    const todos = await readTodos();
    expect(todos).toHaveLength(2);
    expect(todos.filter((t) => !t.completed)).toHaveLength(1);
  });
});

describe('刹车：畸形数据与开关', () => {
  it('todo 是字符串 / 数字 / 缺 text → 一律当「不需要」', async () => {
    for (const bad of ['要加待办', 123, { needed: true }, { needed: 'yes', text: 'x' }, { needed: true, text: '   ' }]) {
      aiBehavior.payload = { students: [], category: '其他', tags: [], summary: '', todo: bad };
      await postRecordAndSettle('畸形 todo 测试 ' + JSON.stringify(bad));
      expect(await readTodos(), `todo=${JSON.stringify(bad)} 不该生成`).toHaveLength(0);
    }
  });

  it('needed:false 时即使带了 text 也不生成', async () => {
    aiBehavior.payload = { students: [], category: '其他', tags: [], summary: '', todo: { needed: false, text: '不该出现' } };
    await postRecordAndSettle('needed false');
    expect(await readTodos()).toHaveLength(0);
  });

  it('总开关关掉后完全不碰待办文件（连已有的也不动）', async () => {
    await writeJsonFile('配置/待办.json', [{ id: 'keep', text: '原有待办', completed: false, createdAt: '2026-09-01T00:00:00.000Z' }]);
    await request(app).put('/api/preferences').send({ autoTodo: { enabled: false } }).expect(200);

    aiBehavior.payload = {
      students: ['王小雨'], category: '学习', tags: [], summary: '',
      todo: { needed: true, text: '找王小雨聊聊', reason: '' },
    };
    await postRecordAndSettle('王小雨的事');
    const todos = await readTodos();
    expect(todos).toHaveLength(1);
    expect(todos[0].id).toBe('keep'); // 只有原有那条，没被加也没被动
  });

  it('AI 未配置时一条待办都不生成，记录照常保存', async () => {
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.AI_BASE_URL;
    const app2 = createApp(tmpDir);
    await request(app2).post('/api/record').send({ text: '没有 AI 的时候' }).expect(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await readTodos()).toHaveLength(0);
    const today = new Date().toLocaleDateString('sv-SE');
    expect(await readJsonFile<any[]>(`原始记录/${today}.json`, [])).toHaveLength(1);
  });

  it('students 被 AI 返回成字符串时，不能变成「逐字符学生」', async () => {
    aiBehavior.payload = { students: '陈小美', category: '学习', tags: '选科', summary: '', todo: null };
    const recs = await postRecordAndSettle('学生字段畸形');
    expect(recs[0].students).toEqual([]); // 宁可空，也不能是 ['卢','梓','妍']
    expect(recs[0].tags).toEqual([]);
  });
});

describe('偏好设置接口', () => {
  it('默认开启，写入后能读回', async () => {
    const def = await request(app).get('/api/preferences').expect(200);
    expect(def.body.autoTodo.enabled).toBe(true);

    await request(app).put('/api/preferences').send({ autoTodo: { enabled: false } }).expect(200);
    expect((await request(app).get('/api/preferences').expect(200)).body.autoTodo.enabled).toBe(false);

    await request(app).put('/api/preferences').send({ autoTodo: { enabled: true } }).expect(200);
    expect((await request(app).get('/api/preferences').expect(200)).body.autoTodo.enabled).toBe(true);
  });

  it('非法入参被拒，且不会把设置写坏', async () => {
    await request(app).put('/api/preferences').send([1, 2]).expect(400);
    await request(app).put('/api/preferences').send({ autoTodo: { enabled: 'yes' } }).expect(400);
    expect((await request(app).get('/api/preferences').expect(200)).body.autoTodo.enabled).toBe(true);
  });

  it('写入设置不会丢掉文件里其它字段', async () => {
    await writeJsonFile('配置/偏好设置.json', { autoTodo: { enabled: true }, somethingElse: { keep: 1 } });
    await request(app).put('/api/preferences').send({ autoTodo: { enabled: false } }).expect(200);
    const raw = await readJsonFile<any>('配置/偏好设置.json', {});
    expect(raw.somethingElse).toEqual({ keep: 1 });
    expect(raw.autoTodo.enabled).toBe(false);
  });
});

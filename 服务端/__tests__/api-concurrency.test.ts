// 并发写入不丢数据 —— 新增文件，不改动既有测试。
//
// 背景：记录/档案都是「读整个 JSON → 改 → 整体写回」，原本没有任何串行化。
// 实测同时提交 10 条记录，接口全部返回 200，实际只存下 3 条，静默丢 7 条。
// 真实触发场景：手机端离线队列补传时会连续快速 POST；或两台设备同时记录。
// 修复是在服务端加了 withDataLock 把「读-改-写」排成队列。
//
// 测试里刻意摘掉 AI key：分析是 fire-and-forget 的，留着会打真实网络请求，
// 既慢又依赖外部服务，还可能与锁产生意外的时序耦合。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedDeepseek = process.env.DEEPSEEK_API_KEY;
const savedOpenai = process.env.OPENAI_API_KEY;

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-concurrency-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedDeepseek;
  if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenai;
});

describe('并发写入不丢数据', () => {
  it('同时提交 10 条记录，全部落盘', async () => {
    const N = 10;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        request(app).post('/api/record').send({ text: `并发第 ${i} 条` })
      )
    );
    results.forEach((r) => expect(r.status).toBe(200));

    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(N);

    // 内容也要都对得上，不能只是数量对
    const texts = list.body.map((r: any) => r.text).sort();
    expect(texts).toEqual(Array.from({ length: N }, (_, i) => `并发第 ${i} 条`).sort());
  });

  it('同时提交 25 条记录，全部落盘（压力更大时也不丢）', async () => {
    const N = 25;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        request(app).post('/api/record').send({ text: `压测第 ${i} 条` })
      )
    );
    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(N);
  });

  it('并发写入 + 并发隐藏，最终状态一致', async () => {
    const N = 8;
    const created = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        request(app).post('/api/record').send({ text: `混合第 ${i} 条` })
      )
    );
    const ids = created.map((r) => r.body.id);

    // 前一半立刻隐藏，与写入交错发生
    await Promise.all(ids.slice(0, N / 2).map((id) => request(app).delete(`/api/record/${id}`)));

    const visible = await request(app).get('/api/records').expect(200);
    const hidden = await request(app).get('/api/records?hidden=1').expect(200);
    expect(visible.body).toHaveLength(N / 2);
    expect(hidden.body).toHaveLength(N / 2);
    // 可见 + 隐藏 = 全部，一条都不能凭空消失
    expect(visible.body.length + hidden.body.length).toBe(N);
  });
});

// ── 幂等：同一 clientId 重发不会产生第二条记录 ──────────────────
// 场景：离线队列补传时「POST 成功但本地删除失败」，下轮会把同一条重发。
// 服务端按 clientId 去重后，重复提交返回已存在的那条而不是新建。
describe('幂等提交（客户端重发不产生重复记录）', () => {
  it('同一 clientId 提交两次，只产生一条记录', async () => {
    const body = { text: '离线补传的记录', clientId: 'c_test_abc123' };

    const first = await request(app).post('/api/record').send(body).expect(200);
    const second = await request(app).post('/api/record').send(body).expect(200);

    expect(second.body.id).toBe(first.body.id);        // 返回同一条
    expect(second.body.duplicate).toBe(true);

    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(1);
  });

  it('不同 clientId 正常产生两条', async () => {
    await request(app).post('/api/record').send({ text: 'A', clientId: 'c_a' }).expect(200);
    await request(app).post('/api/record').send({ text: 'B', clientId: 'c_b' }).expect(200);
    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(2);
  });

  it('不带 clientId 时行为不变（老客户端兼容）', async () => {
    await request(app).post('/api/record').send({ text: '无幂等键 1' }).expect(200);
    await request(app).post('/api/record').send({ text: '无幂等键 2' }).expect(200);
    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(2);
  });

  it('并发重发同一 clientId 也只落一条', async () => {
    const body = { text: '并发重发', clientId: 'c_race_1' };
    await Promise.all([
      request(app).post('/api/record').send(body),
      request(app).post('/api/record').send(body),
      request(app).post('/api/record').send(body),
    ]);
    const list = await request(app).get('/api/records').expect(200);
    expect(list.body).toHaveLength(1);
  });
});

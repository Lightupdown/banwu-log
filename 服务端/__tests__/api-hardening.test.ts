// 加固回归测试 —— 新增文件，不改动既有测试。
//
// 锁住三个「真能出事」的严重问题（均由服务端安全审计发现并在线上实测复现）：
//   1. 鉴权可被大小写绕过：中间件用大小写敏感的 startsWith('/api/')，而 Express 路由
//      默认大小写不敏感 → GET /API/roster 直接返回全班名单（含身份证号），口令形同虚设。
//   2. date 参数路径穿越：请假/违纪/积分的 date 直接拼路径 → 可在数据目录之外创建/覆写 .json。
//   3. 畸形入参打崩进程：`{"text":123}` 抛 TypeError → Express 4 不接 async rejection
//      → unhandledRejection → 进程退出（生产任务计划每分钟重启 = 崩溃循环）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

const TOKEN = 'hardening-token-7k2';
let tmpDir: string;
let app: ReturnType<typeof createApp>;
const savedToken = process.env.ACCESS_TOKEN;
const savedDeepseek = process.env.DEEPSEEK_API_KEY;
const savedOpenai = process.env.OPENAI_API_KEY;

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  process.env.ACCESS_TOKEN = TOKEN;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-hardening-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.ACCESS_TOKEN; else process.env.ACCESS_TOKEN = savedToken;
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedDeepseek;
  if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedOpenai;
});

describe('鉴权不能被大小写绕过', () => {
  const paths = ['/api/stats', '/API/stats', '/Api/Stats', '/API/STATS', '/API/roster', '/API/records', '/API/todos', '/ApI/student/张三'];

  for (const p of paths) {
    it(`无凭证访问 ${p} → 401`, async () => {
      await request(app).get(p).expect(401);
    });
  }

  it('带正确凭证仍可正常访问（回归）', async () => {
    await request(app).get('/api/stats').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    await request(app).get('/API/stats').set('Authorization', `Bearer ${TOKEN}`).expect(200);
  });

  it('登录接口不受影响（大小写都可访问）', async () => {
    await request(app).post('/api/login').send({ token: TOKEN }).expect(200);
  });
});

describe('date 参数不能穿越路径', () => {
  const payloads = ['../../pwned', '..%2F..%2Fpwned', '/etc/passwd', '2026-09-20/../../pwned', '..\\..\\pwned', ''];

  for (const d of payloads) {
    it(`POST /api/leaves date=${JSON.stringify(d)} 不在数据目录外建文件`, async () => {
      await request(app)
        .post('/api/leaves')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ studentName: '张三', reason: '测试', date: d });

      // 数据目录的上一级不应出现任何 pwned 文件
      const parent = path.dirname(tmpDir);
      const leaked = (await fs.readdir(parent)).filter((f) => f.startsWith('pwned'));
      expect(leaked).toEqual([]);
    });
  }

  it('合法 date 仍然生效（回归）', async () => {
    await request(app)
      .post('/api/leaves')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ studentName: '张三', reason: '事假', date: '2026-03-05' })
      .expect(200);

    const files = await fs.readdir(path.join(tmpDir, '请假记录'));
    expect(files).toContain('2026-03-05.json');
  });
});

describe('畸形入参不会打崩服务', () => {
  const badBodies: any[] = [
    { text: 123 },
    { text: [] },
    { text: null },
    { text: { a: 1 } },
    { text: '正常文字', photos: [123] },
    { text: '正常文字', photos: [123, { a: 1 }] },
    { photos: 'not-an-array' },
    [],
  ];

  badBodies.forEach((body, i) => {
    it(`第 ${i + 1} 种畸形 body 有响应且不抛异常`, async () => {
      const res = await request(app)
        .post('/api/record')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);
      // 关键不是具体状态码，而是「一定拿到了响应」且不是 5xx 崩栈
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(500);
    });
  });

  it('畸形 body 之后服务仍可正常使用', async () => {
    await request(app).post('/api/record').set('Authorization', `Bearer ${TOKEN}`).send({ text: 123 });
    const res = await request(app).get('/api/stats').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.body.rosterCount).toBeDefined();
  });

  it('非法 time 不会产生 NaN-NaN-NaN.json', async () => {
    await request(app)
      .post('/api/record')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ text: '非法时间的记录', time: 'not-a-date' })
      .expect(200);

    const files = await fs.readdir(path.join(tmpDir, '原始记录'));
    expect(files.some((f) => f.includes('NaN'))).toBe(false);
  });
});

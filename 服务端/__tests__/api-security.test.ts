// 路径穿越防护 —— 新增文件，不改动既有测试。
//
// 背景（实测发现的真实漏洞）：
//   1. GET /api/photo/:filename 直接 path.join 拼接，`/api/photo/..%2F..%2F配置%2F机密.txt`
//      能读到照片目录之外的任意文件 —— 最严重可以读到 .env（DeepSeek Key + 访问口令）。
//   2. GET /api/student/:name 同理，能读到任意 .json 文件。
//   3. DELETE /api/roster/:name 的 fs.rm 也用未消毒的名字拼路径（被前置校验挡着，
//      但一旦有人导入含 `/` 的姓名的名单就会失效）。
// 修法：统一在拼路径前做 safePathSegment 消毒（剥掉 `/` 和 `\`，拦掉 `.` / `..`）。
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
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-security-test-'));
  app = createApp(tmpDir);
  // 在数据目录里放一个「机密」文件，任何能读到它的请求都算穿越成功
  await fs.mkdir(path.join(tmpDir, '配置', '照片'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, '配置', '机密.txt'), 'TOP_SECRET_MARKER', 'utf-8');
  await fs.writeFile(path.join(tmpDir, '配置', '机密.json'), '{"secret":"TOP_SECRET_MARKER"}', 'utf-8');
  // 一张正常的照片，用于回归
  await fs.writeFile(path.join(tmpDir, '配置', '照片', 'ok.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = savedDeepseek;
  if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenai;
});

const TRAVERSALS = [
  '..%2F..%2F配置%2F机密.txt',
  '%2e%2e%2f%2e%2e%2f配置%2f机密.txt',
  '....%2f....%2f配置%2f机密.txt',
  '..%5C..%5C配置%5C机密.txt',
  '..%2F..%2F..%2F..%2Fetc%2Fpasswd',
];

describe('GET /api/photo/:filename 路径穿越防护', () => {
  for (const payload of TRAVERSALS) {
    it(`挡住 ${decodeURIComponent(payload)}`, async () => {
      const res = await request(app).get(`/api/photo/${payload}`);
      expect(res.status).not.toBe(200);
      expect(res.text || '').not.toContain('TOP_SECRET_MARKER');
      expect(res.text || '').not.toContain('root:');
    });
  }

  it('正常照片仍能读取（回归）', async () => {
    const res = await request(app).get('/api/photo/ok.jpg').expect(200);
    expect(res.headers['content-type']).toContain('image/jpeg');
  });

  it('不存在的照片返回 404', async () => {
    await request(app).get('/api/photo/nope.jpg').expect(404);
  });
});

describe('GET /api/student/:name 路径穿越防护', () => {
  for (const payload of TRAVERSALS) {
    it(`挡住 ${decodeURIComponent(payload)}`, async () => {
      const res = await request(app).get(`/api/student/${payload}`);
      expect(JSON.stringify(res.body || {})).not.toContain('TOP_SECRET_MARKER');
    });
  }

  it('正常学生查询不受影响（回归）', async () => {
    await request(app).post('/api/roster/batch').send({ text: '张三\n李四' }).expect(200);
    const res = await request(app).get('/api/student/张三').expect(200);
    expect(res.body.profile.name).toBe('张三');
  });
});

describe('DELETE /api/roster/:name 不越界删文件', () => {
  it('即便名单里存在含路径分隔符的名字，也不会删到档案目录之外', async () => {
    // 模拟「有人导入了恶意姓名的名单」这一前提
    await request(app).post('/api/roster/batch').send({ text: '..%2F..%2F配置%2F机密' }).expect(200);
    await request(app).delete('/api/roster/..%2F..%2F配置%2F机密');

    // 机密文件必须还在
    const still = await fs.readFile(path.join(tmpDir, '配置', '机密.txt'), 'utf-8');
    expect(still).toBe('TOP_SECRET_MARKER');
  });
});

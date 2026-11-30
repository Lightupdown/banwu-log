// 可选口令鉴权（ACCESS_TOKEN）—— 新增文件，不改动既有 5 个测试文件。
//
// 核心约定：不设 ACCESS_TOKEN 时行为必须与从前完全一致（否则会破坏局域网自用场景）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

const TOKEN = 'test-token-9f3a';
let tmpDir: string;
const originalToken = process.env.ACCESS_TOKEN;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-auth-test-'));
  delete process.env.ACCESS_TOKEN;
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (originalToken === undefined) delete process.env.ACCESS_TOKEN;
  else process.env.ACCESS_TOKEN = originalToken;
});

describe('未设 ACCESS_TOKEN（默认，局域网自用）', () => {
  it('不鉴权，接口照常可访问', async () => {
    const app = createApp(tmpDir);
    await request(app).get('/api/records').expect(200);
  });

  it('/api/login 直接放行并说明鉴权未启用', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).post('/api/login').send({ token: '随便' }).expect(200);
    expect(res.body.authDisabled).toBe(true);
  });

  it('页面导航不被跳转到登录页', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).get('/').set('Accept', 'text/html');
    expect(res.status).toBe(200);
  });
});

describe('设了 ACCESS_TOKEN', () => {
  beforeEach(() => { process.env.ACCESS_TOKEN = TOKEN; });

  it('未带凭证访问接口 → 401', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).get('/api/records').expect(401);
    expect(res.body.error).toBe('未登录');
  });

  it('未带凭证的页面导航 → 跳登录页', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).get('/').set('Accept', 'text/html').expect(302);
    expect(res.headers.location).toBe('/login.html');
  });

  it('静态资源放行（登录页要靠它们显示）', async () => {
    const app = createApp(tmpDir);
    await request(app).get('/login.html').expect(200);
    await request(app).get('/css/app.css').expect(200);
  });

  it('口令错误 → 401 且不下发 Cookie', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).post('/api/login').send({ token: '错的' }).expect(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('登录成功下发 Cookie，凭 Cookie 可访问接口', async () => {
    const app = createApp(tmpDir);
    const login = await request(app).post('/api/login').send({ token: TOKEN }).expect(200);
    const cookie = login.headers['set-cookie'][0];
    expect(cookie).toContain('banwu_token=');
    expect(cookie).toContain('HttpOnly');

    await request(app).get('/api/records').set('Cookie', cookie).expect(200);
  });

  it('凭 Bearer 头可访问（跨源插件面板走这条路）', async () => {
    const app = createApp(tmpDir);
    await request(app).get('/api/records').set('Authorization', `Bearer ${TOKEN}`).expect(200);
  });

  it('Bearer 口令错误 → 401', async () => {
    const app = createApp(tmpDir);
    // 头值只能是 ASCII，别用中文
    await request(app).get('/api/records').set('Authorization', 'Bearer wrong-token-0000').expect(401);
  });

  it('写操作同样受保护（不能绕过鉴权记一笔）', async () => {
    const app = createApp(tmpDir);
    await request(app).post('/api/record').send({ text: '未授权写入' }).expect(401);
  });

  it('登出后 Cookie 失效', async () => {
    const app = createApp(tmpDir);
    const out = await request(app).post('/api/logout').expect(200);
    expect(out.headers['set-cookie'][0]).toContain('Max-Age=0');
    await request(app).get('/api/records').set('Cookie', 'banwu_token=').expect(401);
  });

  it('Cookie 长度不同也不崩（timingSafeEqual 需等长，已前置判断）', async () => {
    const app = createApp(tmpDir);
    await request(app).get('/api/records').set('Cookie', 'banwu_token=x').expect(401);
  });

  it('CORS 允许 Authorization 头（供跨源调用）', async () => {
    const app = createApp(tmpDir);
    const res = await request(app).options('/api/records').expect(204);
    expect(res.headers['access-control-allow-headers']).toContain('Authorization');
  });
});

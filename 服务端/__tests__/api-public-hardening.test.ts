// 公网暴露（Tailscale Funnel）相关的加固 —— 新增文件，不改动既有测试。
//
// 背景：服务原本只在校园局域网里，2026-09-20 为了绕开手机端第三方客户端的
// 「每天只能打开 3 次网页」限制，把它用 Tailscale Funnel 挂到了公网。于是：
//   1. /api/login 成了全世界都能敲的门，必须限流（原来可以无限次试口令）
//   2. 鉴权必须早于 express.json，否则匿名请求能先让服务端解析 15MB body
//   3. HTTPS 下发的 Cookie 应当带 Secure（但局域网明文 HTTP 那条退路不能弄坏）
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const TOKEN = 'test-token-for-public-hardening';
const savedToken = process.env.ACCESS_TOKEN;

beforeEach(async () => {
  process.env.ACCESS_TOKEN = TOKEN;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-public-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.ACCESS_TOKEN;
  else process.env.ACCESS_TOKEN = savedToken;
});

describe('鉴权必须早于 body 解析', () => {
  it('匿名发一段畸形 JSON：返回 401 而不是 400（说明没走到 json 解析）', async () => {
    // 顺序若被改回「先 express.json」，body-parser 会先抛 400 请求格式不正确
    const res = await request(app)
      .post('/api/record')
      .set('Content-Type', 'application/json')
      .send('{"text": 这不是合法 JSON');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('未登录');
  });

  it('匿名发 15MB 的超大 body：不会被缓冲解析（拒绝或直接掐断上传）', async () => {
    const huge = JSON.stringify({ text: 'x'.repeat(15 * 1024 * 1024) });
    // 服务端在鉴权处就回了 401，此时 15MB 还没传完 —— 于是可能有两种表现：
    //   a) 客户端拿到 401（上传恰好已进内核缓冲）
    //   b) 连接被重置（服务端不再读 body，客户端写不进去）
    // 两种都说明「body 没有被解析」。反而是**先解析再拒绝**才会返回 400/413，
    // 那才是要防的情况。
    let status = 0;
    let reset = false;
    try {
      status = (await request(app).post('/api/record').set('Content-Type', 'application/json').send(huge)).status;
    } catch (e: any) {
      reset = /ECONNRESET|EPIPE/.test(String(e?.message || e));
    }
    expect(reset || status === 401, `status=${status} reset=${reset}`).toBe(true);
  }, 30000);

  it('带了正确口令就不受影响，正常解析 body', async () => {
    const res = await request(app)
      .post('/api/record')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ text: '正常记录' })
      .expect(200);
    expect(res.body.id).toBeTruthy();
  });

  it('OPTIONS 预检不需要口令（否则跨源前端全挂）', async () => {
    await request(app).options('/api/records').expect(204);
  });
});

describe('/api/login 失败限流', () => {
  // 实测背景（用两台不同公网 IP 的机器验证过）：经 Tailscale Funnel 进来时服务端拿不到
  // 客户端 IP —— socket 是 127.0.0.1，也没有可用的 XFF，所有公网客户端**共用一个桶**。
  // 对这种桶硬锁会把老师一起锁在门外（实测学校那台机器没输错也被锁），所以分两种桶：
  //   能区分客户端（精确桶）→ 硬锁 429；分不出来（共享桶）→ 只降速，永远 401。
  it('【共享桶】连错到阈值也只是降速，正确口令永远登得进来（谁都没法把老师锁在门外）', async () => {
    // 不带 XFF：supertest 的 socket 是 127.0.0.1 → 走共享桶，等价于公网那条路
    for (let i = 1; i <= 12; i++) {
      const r = await request(app).post('/api/login').send({ token: `错的-${i}` });
      expect(r.status, `第 ${i} 次错误口令不该被硬锁`).toBe(401);
    }
    const ok = await request(app).post('/api/login').send({ token: TOKEN });
    expect(ok.status, '共享桶把正确口令也拒了 —— 等于谁都能把老师锁在门外').toBe(200);
    expect(String(ok.headers['set-cookie'][0])).toContain('banwu_token=');
  }, 30000);

  it('【精确桶】显式开启 TRUST_PROXY_HEADERS 后，XFF 生效并照常硬锁（带 Retry-After）', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 1; i <= 10; i++) {
      const r = await request(app3).post('/api/login')
        .set('X-Forwarded-For', '203.0.113.9').send({ token: `错的-${i}` });
      expect(r.status, `第 ${i} 次错误口令`).toBe(401);
    }
    const locked = await request(app3).post('/api/login')
      .set('X-Forwarded-For', '203.0.113.9').send({ token: '再试一次' });
    expect(locked.status).toBe(429);
    expect(locked.headers['retry-after']).toBeTruthy();
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('【精确桶】锁定期内即使口令正确也拒绝（防「试到对为止」）', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 0; i < 10; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' });
    }
    const res = await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: TOKEN });
    expect(res.status).toBe(429);
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('【精确桶】一个来源被锁不影响另一个来源', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 0; i < 10; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' });
    }
    await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' }).expect(429);
    await request(app3).post('/api/login').set('X-Forwarded-For', '198.51.100.7').send({ token: TOKEN }).expect(200);
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('XFF 只认最后一段（前面那截是调用方自报的，不能信）', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 0; i < 10; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' });
    }
    // 前面塞一段伪造值不该改变归属：这次仍算在 203.0.113.9 头上，因此照样被锁
    const spoofed = await request(app3).post('/api/login')
      .set('X-Forwarded-For', '1.2.3.4, 203.0.113.9').send({ token: 'x' });
    expect(spoofed.status).toBe(429);
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('没到阈值时，正确口令仍能登录成功', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 0; i < 9; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' });
    }
    const res = await request(app3).post('/api/login')
      .set('X-Forwarded-For', '203.0.113.9').send({ token: TOKEN }).expect(200);
    expect(String(res.headers['set-cookie'][0])).toContain('banwu_token=');
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('成功登录会清零失败计数（正常使用不会被自己的手滑连累）', async () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    const app3 = createApp(tmpDir);
    for (let i = 0; i < 9; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' });
    }
    await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: TOKEN }).expect(200);
    for (let i = 0; i < 9; i++) {
      await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: 'x' }).expect(401);
    }
    await request(app3).post('/api/login').set('X-Forwarded-For', '203.0.113.9').send({ token: TOKEN }).expect(200);
    delete process.env.TRUST_PROXY_HEADERS;
  });

  it('【默认】不信任代理头：伪造 XFF 也改变不了归属，更锁不住别人', async () => {
    // 默认 TRUST_PROXY_HEADERS 未设 → 回环 socket 一律算共享桶
    for (let i = 1; i <= 12; i++) {
      const r = await request(app).post('/api/login')
        .set('X-Forwarded-For', `10.0.0.${i}`).send({ token: `错的-${i}` });
      expect(r.status, `第 ${i} 次不该出现 429`).toBe(401);
    }
    const ok = await request(app).post('/api/login')
      .set('X-Forwarded-For', '10.0.0.99').send({ token: TOKEN });
    expect(ok.status).toBe(200);
  }, 30000);

  it('鉴权未启用时不限流（保持旧行为）', async () => {
    delete process.env.ACCESS_TOKEN;
    const app2 = createApp(tmpDir);
    for (let i = 0; i < 15; i++) {
      await request(app2).post('/api/login').send({ token: '随便' }).expect(200);
    }
  });
});

describe('Secure Cookie 只在 HTTPS 下发', () => {
  it('走 HTTPS（X-Forwarded-Proto: https）时带 Secure', async () => {
    const res = await request(app)
      .post('/api/login')
      .set('X-Forwarded-Proto', 'https')
      .send({ token: TOKEN })
      .expect(200);
    expect(String(res.headers['set-cookie'][0])).toContain('Secure');
    expect(String(res.headers['set-cookie'][0])).toContain('HttpOnly');
    expect(String(res.headers['set-cookie'][0])).toContain('SameSite=Lax');
  });

  it('局域网明文 HTTP 下不带 Secure（否则那条直连退路会登录不上）', async () => {
    const res = await request(app).post('/api/login').send({ token: TOKEN }).expect(200);
    expect(String(res.headers['set-cookie'][0])).not.toContain('Secure');
  });

  it('登出同样跟随协议', async () => {
    const res = await request(app).post('/api/logout').set('X-Forwarded-Proto', 'https').expect(200);
    expect(String(res.headers['set-cookie'][0])).toContain('Max-Age=0');
    expect(String(res.headers['set-cookie'][0])).toContain('Secure');
  });
});

describe('公网暴露后核心接口仍然只认口令', () => {
  it('匿名访问名单/记录/照片一律 401', async () => {
    for (const u of ['/api/roster', '/api/records', '/api/stats', '/api/today', '/api/photo/x.jpg', '/api/students']) {
      await request(app).get(u).expect(401);
    }
  });

  it('大小写变体也仍然挡住（历史漏洞的回归）', async () => {
    for (const u of ['/API/roster', '/Api/Records', '/API/STATS']) {
      await request(app).get(u).expect(401);
    }
  });

  it('带了口令就能正常读', async () => {
    await request(app).get('/api/stats').set('Authorization', `Bearer ${TOKEN}`).expect(200);
  });
});

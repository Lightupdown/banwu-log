// 2026-07-27 第二轮·AI评语新增用例：POST/PUT /api/comment
// 只新增，不改动 api.test.ts / api-usability.test.ts 里任何旧用例
// 测试不真实调 AI：404 用例在调 AI 前拦截；无 key 用例临时清空环境变量再恢复
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-test-comment-'));
  // 种名单：张三在名单内
  await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
  await fs.writeFile(
    path.join(tmpDir, '配置', '学生名单.json'),
    JSON.stringify([{ name: '张三', studentId: '01', gender: '男', birthday: '' }])
  );
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('PUT /api/comment', () => {
  it('整体写入后 GET 学生档案回读一致', async () => {
    const comments = [
      { text: '第一条评语：勤奋踏实。', createdAt: '2026-07-01T00:00:00.000Z' },
      { text: '第二条评语：期末进步明显。', createdAt: '2026-07-02T00:00:00.000Z' },
    ];
    await request(app).put('/api/comment').send({ name: '张三', comments }).expect(200);

    const res = await request(app).get('/api/student/张三').expect(200);
    expect(res.body.profile.comments).toEqual(comments);
  });

  it('二次整体写覆盖旧数组（编辑保存场景）', async () => {
    await request(app).put('/api/comment').send({
      name: '张三',
      comments: [{ text: '旧评语', createdAt: '2026-07-01T00:00:00.000Z' }],
    }).expect(200);
    await request(app).put('/api/comment').send({
      name: '张三',
      comments: [{ text: '改过的评语', createdAt: '2026-07-01T00:00:00.000Z' }],
    }).expect(200);

    const res = await request(app).get('/api/student/张三').expect(200);
    expect(res.body.profile.comments).toEqual([
      { text: '改过的评语', createdAt: '2026-07-01T00:00:00.000Z' },
    ]);
  });

  it('comments 非数组返回 400', async () => {
    const res = await request(app).put('/api/comment').send({ name: '张三', comments: '不是数组' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('缺 name 返回 400', async () => {
    const res = await request(app).put('/api/comment').send({ comments: [] });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/comment', () => {
  it('名单外学生返回 404', async () => {
    const res = await request(app).post('/api/comment').send({ name: '不存在的人' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBeTruthy();
  });

  it('未配置 API key 时返回友好错误而非 500', async () => {
    const savedDS = process.env.DEEPSEEK_API_KEY;
    const savedOA = process.env.OPENAI_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const res = await request(app).post('/api/comment').send({ name: '张三' });
      expect(res.status).not.toBe(500);
      expect(res.status).toBe(503);
      expect(res.body.error).toBeTruthy();
      // 不应写入任何评语
      const detail = await request(app).get('/api/student/张三').expect(200);
      expect(detail.body.profile.comments || []).toHaveLength(0);
    } finally {
      if (savedDS !== undefined) process.env.DEEPSEEK_API_KEY = savedDS;
      if (savedOA !== undefined) process.env.OPENAI_API_KEY = savedOA;
    }
  });
});

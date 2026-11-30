// 2026-07-28 第四轮·评语打磨新增用例：stripCommentText 输出规整 + POST /api/comment tone 字段
// 只新增，不改动 api.test.ts / api-usability.test.ts / api-comment.test.ts 里任何旧用例
// 测试不真实调 AI：无 key 用例临时清空环境变量再恢复
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';
import { stripCommentText } from '../ai';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-test-polish-'));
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

describe('stripCommentText 输出规整', () => {
  it('剥掉首行称呼（"XX同学："整行去掉）', () => {
    expect(stripCommentText('张三同学：\n你这学期表现踏实，值得肯定。'))
      .toBe('你这学期表现踏实，值得肯定。');
  });

  it('剥掉称呼用逗号/冒号的变体', () => {
    expect(stripCommentText('张三，\n你本学期进步明显。')).toBe('你本学期进步明显。');
    expect(stripCommentText('张三:\n你本学期进步明显。')).toBe('你本学期进步明显。');
  });

  it('去 markdown 符号（加粗/标题/列表）', () => {
    expect(stripCommentText('**你本学期**学习态度认真。'))
      .toBe('你本学期学习态度认真。');
    expect(stripCommentText('## 学期评语\n你本学期学习态度认真。'))
      .toBe('学期评语\n你本学期学习态度认真。');
    expect(stripCommentText('- 你本学期学习态度认真。'))
      .toBe('你本学期学习态度认真。');
  });

  it('空输入返回空字符串', () => {
    expect(stripCommentText('')).toBe('');
    expect(stripCommentText('   \n  ')).toBe('');
  });

  it('无称呼的正文原样保留（不误伤"你"开头的正文）', () => {
    const body = '你这学期在课堂上举手积极，学习态度踏实。希望你继续保持。';
    expect(stripCommentText(body)).toBe(body);
  });
});

describe('POST /api/comment tone 字段', () => {
  it('带 tone 字段：名单外学生仍返回 404（在调 AI 前拦截）', async () => {
    const res = await request(app).post('/api/comment').send({ name: '不存在的人', tone: 'encourage' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBeTruthy();
  });

  it('带 tone 字段：未配置 API key 时仍 503 而非 400', async () => {
    const savedDS = process.env.DEEPSEEK_API_KEY;
    const savedOA = process.env.OPENAI_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      for (const tone of ['encourage', 'warn', '不存在的口吻']) {
        const res = await request(app).post('/api/comment').send({ name: '张三', tone });
        expect(res.status).toBe(503);
        expect(res.body.error).toBeTruthy();
      }
      // 不应写入任何评语
      const detail = await request(app).get('/api/student/张三').expect(200);
      expect(detail.body.profile.comments || []).toHaveLength(0);
    } finally {
      if (savedDS !== undefined) process.env.DEEPSEEK_API_KEY = savedDS;
      if (savedOA !== undefined) process.env.OPENAI_API_KEY = savedOA;
    }
  });
});

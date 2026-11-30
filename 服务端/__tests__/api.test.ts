import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ─── POST /api/record ───────────────────────────────────────────

describe('POST /api/record', () => {
  it('saves a record successfully', async () => {
    const res = await request(app)
      .post('/api/record')
      .send({ text: '今天班里开了运动会' })
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.id).toBeTruthy();
    expect(res.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('saves with custom time', async () => {
    const res = await request(app)
      .post('/api/record')
      .send({ text: '测试自定义时间', time: '2024-03-15T10:30:00Z' })
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.date).toBe('2024-03-15');
  });

  it('rejects empty text', async () => {
    const res = await request(app)
      .post('/api/record')
      .send({ text: '' })
      .expect(400);

    expect(res.body.error).toBe('内容不能为空');
  });

  it('rejects whitespace-only text', async () => {
    const res = await request(app)
      .post('/api/record')
      .send({ text: '   \n\t  ' })
      .expect(400);

    expect(res.body.error).toBe('内容不能为空');
  });

  it('rejects missing text field', async () => {
    const res = await request(app)
      .post('/api/record')
      .send({ time: '2024-01-01' })
      .expect(400);

    expect(res.body.error).toBe('内容不能为空');
  });

  it('appends multiple records on the same date', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '第一条记录', time: '2024-06-01T08:00:00Z' })
      .expect(200);

    await request(app)
      .post('/api/record')
      .send({ text: '第二条记录', time: '2024-06-01T09:00:00Z' })
      .expect(200);

    const records = await request(app).get('/api/records').expect(200);
    expect(records.body).toHaveLength(2);
    expect(records.body[0].text).toBe('第二条记录');
    expect(records.body[1].text).toBe('第一条记录');
  });

  it('creates separate entries for different dates', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '第一天', time: '2024-06-01T08:00:00Z' })
      .expect(200);

    await request(app)
      .post('/api/record')
      .send({ text: '第二天', time: '2024-06-02T08:00:00Z' })
      .expect(200);

    const file1 = JSON.parse(await fs.readFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), 'utf-8'));
    const file2 = JSON.parse(await fs.readFile(path.join(tmpDir, '原始记录', '2024-06-02.json'), 'utf-8'));

    expect(file1).toHaveLength(1);
    expect(file1[0].text).toBe('第一天');
    expect(file2).toHaveLength(1);
    expect(file2[0].text).toBe('第二天');
  });

  it('handles special characters', async () => {
    const text = '中文测试 🎉🎉🎉\n- 列表项\n**粗体**\n换行测试';
    const res = await request(app)
      .post('/api/record')
      .send({ text, time: '2024-06-01T08:00:00Z' })
      .expect(200);

    expect(res.body.ok).toBe(true);

    const records = JSON.parse(await fs.readFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), 'utf-8'));
    expect(records[0].text).toBe(text);
  });

  it('handles very long text input', async () => {
    const longText = '很长的记录'.repeat(1000);
    const res = await request(app)
      .post('/api/record')
      .send({ text: longText, time: '2024-06-01T08:00:00Z' })
      .expect(200);

    expect(res.body.ok).toBe(true);
    const records = JSON.parse(await fs.readFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), 'utf-8'));
    expect(records[0].text).toBe(longText);
  });

  it('record has correct JSON structure', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '格式测试', time: '2024-06-01T08:00:00Z' })
      .expect(200);

    const records = JSON.parse(await fs.readFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), 'utf-8'));
    const r = records[0];
    expect(r.id).toBeTruthy();
    expect(r.text).toBe('格式测试');
    expect(r.time).toBe('2024-06-01T08:00:00Z');
    expect(r.tags).toEqual([]);
    expect(r.students).toEqual([]);
    expect(r.category).toBe('其他');
    expect(r.hidden).toBe(false);
    expect(r.edited).toBe(false);
  });
});

// ─── PUT /api/record/:id ────────────────────────────────────────

describe('PUT /api/record/:id', () => {
  it('edits a record successfully', async () => {
    const save = await request(app)
      .post('/api/record')
      .send({ text: '原始内容', time: '2024-06-01T08:00:00Z' });

    const res = await request(app)
      .put(`/api/record/${save.body.id}`)
      .send({ text: '修改后内容' })
      .expect(200);

    expect(res.body.ok).toBe(true);

    const records = await request(app).get('/api/records');
    expect(records.body[0].text).toBe('修改后内容');
    expect(records.body[0].edited).toBe(true);
  });

  it('rejects empty text on edit', async () => {
    const save = await request(app)
      .post('/api/record')
      .send({ text: '原始内容', time: '2024-06-01T08:00:00Z' });

    await request(app)
      .put(`/api/record/${save.body.id}`)
      .send({ text: '' })
      .expect(400);
  });

  it('returns 404 for non-existent record', async () => {
    await request(app)
      .put('/api/record/nonexistent')
      .send({ text: '新内容' })
      .expect(404);
  });
});

// ─── DELETE /api/record/:id ─────────────────────────────────────

describe('DELETE /api/record/:id', () => {
  it('soft deletes a record', async () => {
    const save = await request(app)
      .post('/api/record')
      .send({ text: '要删除的记录', time: '2024-06-01T08:00:00Z' });

    await request(app)
      .delete(`/api/record/${save.body.id}`)
      .expect(200);

    const records = await request(app).get('/api/records');
    expect(records.body).toHaveLength(0);
  });

  it('hidden records are not returned in GET', async () => {
    const save1 = await request(app)
      .post('/api/record')
      .send({ text: '保留', time: '2024-06-01T08:00:00Z' });
    const save2 = await request(app)
      .post('/api/record')
      .send({ text: '隐藏', time: '2024-06-01T09:00:00Z' });

    await request(app).delete(`/api/record/${save2.body.id}`);

    const records = await request(app).get('/api/records');
    expect(records.body).toHaveLength(1);
    expect(records.body[0].text).toBe('保留');
  });

  it('returns 404 for non-existent record', async () => {
    await request(app).delete('/api/record/nonexistent').expect(404);
  });
});

// ─── GET /api/records ───────────────────────────────────────────

describe('GET /api/records', () => {
  it('returns empty array when no records exist', async () => {
    const res = await request(app)
      .get('/api/records')
      .expect(200);

    expect(res.body).toEqual([]);
  });

  it('returns records sorted by time descending', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '六月', time: '2024-06-01T08:00:00Z' });
    await request(app)
      .post('/api/record')
      .send({ text: '三月', time: '2024-03-01T08:00:00Z' });
    await request(app)
      .post('/api/record')
      .send({ text: '十二月', time: '2024-12-01T08:00:00Z' });

    const res = await request(app)
      .get('/api/records')
      .expect(200);

    expect(res.body).toHaveLength(3);
    expect(res.body[0].text).toBe('十二月');
    expect(res.body[1].text).toBe('六月');
    expect(res.body[2].text).toBe('三月');
  });

  it('excludes hidden records', async () => {
    const save = await request(app)
      .post('/api/record')
      .send({ text: '隐藏的', time: '2024-06-01T08:00:00Z' });
    await request(app)
      .post('/api/record')
      .send({ text: '可见的', time: '2024-06-01T09:00:00Z' });

    await request(app).delete(`/api/record/${save.body.id}`);

    const res = await request(app).get('/api/records');
    expect(res.body).toHaveLength(1);
    expect(res.body[0].text).toBe('可见的');
  });
});

// ─── GET /api/search ────────────────────────────────────────────

describe('GET /api/search', () => {
  it('returns empty for empty query', async () => {
    const res = await request(app)
      .get('/api/search?q=')
      .expect(200);

    expect(res.body).toEqual([]);
  });

  it('finds records matching text', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '孙一鸣上课走神了', time: '2024-06-01T08:00:00Z' });
    await request(app)
      .post('/api/record')
      .send({ text: '李小明考试进步了', time: '2024-06-01T09:00:00Z' });

    const res = await request(app)
      .get('/api/search?q=孙一鸣')
      .expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].text).toContain('孙一鸣');
  });

  it('excludes hidden records from search', async () => {
    const save = await request(app)
      .post('/api/record')
      .send({ text: '孙一鸣的事', time: '2024-06-01T08:00:00Z' });
    await request(app).delete(`/api/record/${save.body.id}`);

    const res = await request(app)
      .get('/api/search?q=孙一鸣')
      .expect(200);

    expect(res.body).toHaveLength(0);
  });

  it('matches multiple space-separated keywords with AND', async () => {
    await request(app)
      .post('/api/record')
      .send({ text: '潘思宇体育课受伤，已处理', time: '2024-06-01T08:00:00Z' });
    await request(app)
      .post('/api/record')
      .send({ text: '潘思宇午休时安静看书', time: '2024-06-01T09:00:00Z' });

    const res = await request(app)
      .get('/api/search?q=' + encodeURIComponent('潘思宇 受伤'))
      .expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].text).toContain('受伤');
  });

  it('files records by local date even when UTC date differs', async () => {
    // 归档日期应是时间戳对应的本地日期，而非 UTC 日期切片
    const ts = '2024-06-01T16:30:00Z';
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    const expectedLocal = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;

    const save = await request(app)
      .post('/api/record')
      .send({ text: '跨日记录', time: ts });

    expect(save.body.date).toBe(expectedLocal);
  });
});

// ─── GET /api/students ──────────────────────────────────────────

describe('GET /api/students', () => {
  it('returns empty array when no students exist', async () => {
    const res = await request(app)
      .get('/api/students')
      .expect(200);

    expect(res.body).toEqual([]);
  });

  it('lists roster students with profile data merged', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '配置', '学生名单.json'),
      JSON.stringify([{ name: '张三', studentId: '01', gender: '男' }])
    );
    await fs.mkdir(path.join(tmpDir, '学生档案'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '学生档案', '张三.json'),
      JSON.stringify({
        name: '张三', class: '', tags: { '学习': 3 },
        summary: '学习认真', recordCount: 3, lastMentioned: '2024-06-01T08:00:00Z'
      })
    );

    const res = await request(app)
      .get('/api/students')
      .expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].name).toBe('张三');
    expect(res.body[0].recordCount).toBe(3);
    expect(res.body[0].studentId).toBe('01');
  });

  it('does not list profile-only students who are not on the roster', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '配置', '学生名单.json'),
      JSON.stringify([{ name: '张三' }])
    );
    await fs.mkdir(path.join(tmpDir, '学生档案'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '学生档案', '李四.json'),
      JSON.stringify({
        name: '李四', class: '', tags: {}, summary: '', recordCount: 5, lastMentioned: ''
      })
    );

    const res = await request(app)
      .get('/api/students')
      .expect(200);

    expect(res.body.map((s: any) => s.name)).toEqual(['张三']);
  });
});

// ─── GET /api/student/:name ─────────────────────────────────────

describe('GET /api/student/:name', () => {
  it('returns profile and records for existing student', async () => {
    await fs.mkdir(path.join(tmpDir, '学生档案'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '学生档案', '张三.json'),
      JSON.stringify({
        name: '张三', class: '', tags: {},
        summary: '', recordCount: 0, lastMentioned: ''
      })
    );

    const res = await request(app)
      .get('/api/student/张三')
      .expect(200);

    expect(res.body.profile.name).toBe('张三');
    expect(res.body.records).toEqual([]);
  });

  it('returns empty profile for non-existing student', async () => {
    const res = await request(app)
      .get('/api/student/不存在的人')
      .expect(200);

    expect(res.body.profile.name).toBe('不存在的人');
    expect(res.body.profile.recordCount).toBe(0);
  });
});

// ─── GET /api/roster ────────────────────────────────────────────

describe('GET /api/roster', () => {
  it('returns empty array when config file does not exist', async () => {
    const res = await request(app)
      .get('/api/roster')
      .expect(200);

    expect(res.body).toEqual([]);
  });

  it('returns roster data from config file', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    const roster = [
      { name: '张三', seat: 1 },
      { name: '李四', seat: 2 },
    ];
    await fs.writeFile(
      path.join(tmpDir, '配置', '学生名单.json'),
      JSON.stringify(roster, null, 2)
    );

    const res = await request(app)
      .get('/api/roster')
      .expect(200);

    expect(res.body).toEqual(roster);
    expect(res.body).toHaveLength(2);
  });
});

// ─── Static file serving ────────────────────────────────────────

describe('Static file serving', () => {
  it('GET / returns the HTML page', async () => {
    const res = await request(app)
      .get('/')
      .expect(200);

    expect(res.text).toContain('<title>班务日志</title>');
    expect(res.text).toContain('textarea');
  });
});

// ─── GET /api/today 预警自动生成待办 ──────────────────────────────

describe('GET /api/today warning todos', () => {
  it('creates a todo for students over the deduction threshold, without duplicates', async () => {
    // 扣分 11 分（默认阈值 10）
    await request(app)
      .post('/api/points')
      .send({ studentName: '张三', type: 'deduct', points: 11, reason: '测试' })
      .expect(200);

    const first = await request(app).get('/api/today').expect(200);
    expect(first.body.warnings).toHaveLength(1);
    expect(first.body.warnings[0].studentName).toBe('张三');
    const todos1 = first.body.todos.filter((t: any) => t.text.includes('约谈 张三'));
    expect(todos1).toHaveLength(1);

    // 再次请求不重复生成
    const second = await request(app).get('/api/today').expect(200);
    const todos2 = second.body.todos.filter((t: any) => t.text.includes('约谈 张三'));
    expect(todos2).toHaveLength(1);
  });

  it('does not create todos when rules are disabled', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '配置', '积分规则.json'),
      JSON.stringify({ deductionThreshold: 10, enabled: false })
    );
    await request(app)
      .post('/api/points')
      .send({ studentName: '李四', type: 'deduct', points: 20, reason: '测试' })
      .expect(200);

    const res = await request(app).get('/api/today').expect(200);
    expect(res.body.warnings).toHaveLength(0);
    expect(res.body.todos.filter((t: any) => t.text.includes('约谈'))).toHaveLength(0);
  });
});

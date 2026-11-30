// 2026-07-28 第三轮·成绩分析新增用例：/api/exams/upload、/api/exams、/api/exam/:id（GET/DELETE）
// 只新增，不改动 api.test.ts / api-usability.test.ts / api-comment.test.ts 里任何旧用例
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import XLSX from 'xlsx';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const roster = [
  { name: '张三', gender: '男', birthday: '' },
  { name: '李四', gender: '女', birthday: '' },
  { name: '王五', gender: '男', birthday: '' },
  { name: '赵六', gender: '女', birthday: '' },
];

function xlsxBuffer(aoa: any[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

async function seedExam(exam: any) {
  await fs.mkdir(path.join(tmpDir, '成绩'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, '成绩', `${exam.id}.json`), JSON.stringify(exam, null, 2));
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-test-exams-'));
  await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, '配置', '学生名单.json'), JSON.stringify(roster));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('POST /api/exams/upload', () => {
  it('导入解析正确：科目/分数/跳过名单外学生', async () => {
    const buf = xlsxBuffer([
      ['姓名', '数学', '语文'],
      ['张三', 60, 80],
      ['李四', 90, 70],
      ['校外人员', 100, 100], // 不在名单，应被跳过
    ]);
    const res = await request(app)
      .post('/api/exams/upload')
      .field('name', '三月月考')
      .field('date', '2026-03-01')
      .attach('file', buf, 'scores.xlsx')
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.exam.name).toBe('三月月考');
    expect(res.body.exam.date).toBe('2026-03-01');
    expect(res.body.exam.subjects).toEqual(['数学', '语文']);
    expect(res.body.exam.studentCount).toBe(2);
    expect(res.body.skipped).toEqual(['校外人员']);

    // 回读原始数据核对
    const detail = await request(app).get(`/api/exam/${res.body.exam.id}`).expect(200);
    expect(detail.body.scores['张三']).toEqual({ 数学: 60, 语文: 80 });
    expect(detail.body.scores['校外人员']).toBeUndefined();
  });

  it('姓名列支持"名字"/"name"，空单元格视为缺考不进 scores', async () => {
    const buf = xlsxBuffer([
      ['名字', '数学'],
      ['张三', 85],
      ['李四', null], // 缺考
    ]);
    const res = await request(app)
      .post('/api/exams/upload')
      .field('name', '周测')
      .field('date', '2026-03-05')
      .attach('file', buf, 'a.xlsx')
      .expect(200);
    expect(res.body.exam.subjects).toEqual(['数学']);
    const detail = await request(app).get(`/api/exam/${res.body.exam.id}`).expect(200);
    expect(detail.body.scores['张三']).toEqual({ 数学: 85 });
    expect(detail.body.scores['李四']).toEqual({}); // 无分数，不进任何科目分母
  });

  it('无姓名列返回 400 友好提示', async () => {
    const buf = xlsxBuffer([
      ['学号', '数学'],
      ['01', 90],
    ]);
    const res = await request(app)
      .post('/api/exams/upload')
      .field('name', '坏表')
      .attach('file', buf, 'bad.xlsx');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('姓名');
  });

  it('全部姓名不在名单里返回 400 且不落盘', async () => {
    const buf = xlsxBuffer([
      ['姓名', '数学'],
      ['校外甲', 90],
    ]);
    const res = await request(app)
      .post('/api/exams/upload')
      .field('name', '无效考试')
      .attach('file', buf, 'bad.xlsx');
    expect(res.status).toBe(400);
    expect(res.body.skipped).toEqual(['校外甲']);
    const list = await request(app).get('/api/exams').expect(200);
    expect(list.body).toEqual([]);
  });

  it('缺考试名称返回 400；坏日期格式返回 400', async () => {
    const buf = xlsxBuffer([['姓名', '数学'], ['张三', 90]]);
    const noName = await request(app).post('/api/exams/upload').attach('file', buf, 'a.xlsx');
    expect(noName.status).toBe(400);
    const badDate = await request(app)
      .post('/api/exams/upload')
      .field('name', '月考')
      .field('date', '2026/03/01')
      .attach('file', buf, 'a.xlsx');
    expect(badDate.status).toBe(400);
  });
});

describe('GET /api/exams 与 DELETE /api/exam/:id', () => {
  it('列表按日期倒序，含科目数/人数', async () => {
    await seedExam({ id: 'exam_a', name: '三月月考', date: '2026-03-01', subjects: ['数学'], scores: { 张三: { 数学: 60 } }, createdAt: '2026-03-01T00:00:00.000Z' });
    await seedExam({ id: 'exam_b', name: '期中考', date: '2026-04-15', subjects: ['数学', '语文'], scores: { 张三: { 数学: 70, 语文: 85 }, 李四: { 数学: 80, 语文: 70 } }, createdAt: '2026-04-15T00:00:00.000Z' });
    const res = await request(app).get('/api/exams').expect(200);
    expect(res.body.map((e: any) => e.id)).toEqual(['exam_b', 'exam_a']);
    expect(res.body[0].subjectCount).toBe(2);
    expect(res.body[0].studentCount).toBe(2);
    expect(res.body[1].subjectCount).toBe(1);
    expect(res.body[1].studentCount).toBe(1);
  });

  it('删除生效：DELETE 后 GET 404、列表移除', async () => {
    await seedExam({ id: 'exam_del', name: '导错的', date: '2026-03-01', subjects: ['数学'], scores: { 张三: { 数学: 60 } }, createdAt: '2026-03-01T00:00:00.000Z' });
    await request(app).delete('/api/exam/exam_del').expect(200);
    await request(app).get('/api/exam/exam_del').expect(404);
    const list = await request(app).get('/api/exams').expect(200);
    expect(list.body).toEqual([]);
  });

  it('删除不存在的考试返回 404', async () => {
    await request(app).delete('/api/exam/exam_不存在').expect(404);
  });
});

// 手算种子：两场考试
// exam1（2026-03-01）：张三 数学60/语文80，李四 数学90/语文70，王五 数学55（语文缺考）
// exam2（2026-04-01）：张三 70/85，李四 80/70，王五 65/75，赵六 88/92（第一次缺考整场）
const exam1 = {
  id: 'exam1', name: '三月月考', date: '2026-03-01', subjects: ['数学', '语文'],
  scores: {
    张三: { 数学: 60, 语文: 80 },
    李四: { 数学: 90, 语文: 70 },
    王五: { 数学: 55 },
  },
  createdAt: '2026-03-01T00:00:00.000Z',
};
const exam2 = {
  id: 'exam2', name: '期中考', date: '2026-04-01', subjects: ['数学', '语文'],
  scores: {
    张三: { 数学: 70, 语文: 85 },
    李四: { 数学: 80, 语文: 70 },
    王五: { 数学: 65, 语文: 75 },
    赵六: { 数学: 88, 语文: 92 },
  },
  createdAt: '2026-04-01T00:00:00.000Z',
};

describe('GET /api/exam/:id 分析', () => {
  beforeEach(async () => {
    await seedExam(exam1);
    await seedExam(exam2);
  });

  it('均分/分数段手算核对（60 归 60-69；缺考不进分母）', async () => {
    const res = await request(app).get('/api/exam/exam1').expect(200);
    // 数学：(60+90+55)/3 = 68.3；段：55→<60, 60→60-69, 90→90-100
    expect(res.body.analysis.subjects['数学'].mean).toBe(68.3);
    expect(res.body.analysis.subjects['数学'].bands).toEqual([1, 1, 0, 0, 1]);
    // 语文：王五缺考不进分母 → (80+70)/2 = 75，不是 50
    expect(res.body.analysis.subjects['语文'].mean).toBe(75);
    expect(res.body.analysis.subjects['语文'].bands).toEqual([0, 0, 1, 1, 0]);
  });

  it('总分/名次/vsPrev/weak 手算核对', async () => {
    const res = await request(app).get('/api/exam/exam2').expect(200);
    const students = res.body.analysis.students;
    // 总分：张三155 > 李四150 > 王五140 > 赵六180？不——赵六 88+92=180，排第一
    expect(students.map((s: any) => s.name)).toEqual(['赵六', '张三', '李四', '王五']);
    expect(students.map((s: any) => s.rank)).toEqual([1, 2, 3, 4]);

    const zhangsan = students.find((s: any) => s.name === '张三');
    expect(zhangsan.total).toBe(155);
    expect(zhangsan.vsPrev.total).toBe(15); // 155 - 140
    expect(zhangsan.vsPrev.subjects).toEqual({ 数学: 10, 语文: 5 });
    expect(zhangsan.vsPrev.prevAbsent).toBe(false);
    // 张三自身均分 77.5，数学 70 低于自身均分且低于班均(71.7) → weak=数学
    expect(zhangsan.weak).toBe('数学');

    const lisi = students.find((s: any) => s.name === '李四');
    expect(lisi.vsPrev.total).toBe(-10); // 150 - 160
    // 李四自身均分 75，语文 70 低于自身均分且低于班均(76.7) → weak=语文
    expect(lisi.weak).toBe('语文');

    // 王五上次语文缺考：语文分差跳过，只有数学差
    const wangwu = students.find((s: any) => s.name === '王五');
    expect(wangwu.vsPrev.subjects).toEqual({ 数学: 10 });
    expect(wangwu.vsPrev.prevAbsent).toBe(false);

    // 赵六第一次整场缺考：prevAbsent=true，total=null，无分差
    const zhaoliu = students.find((s: any) => s.name === '赵六');
    expect(zhaoliu.vsPrev.prevAbsent).toBe(true);
    expect(zhaoliu.vsPrev.total).toBeNull();
    expect(zhaoliu.vsPrev.subjects).toEqual({});
    // 赵六两科都高于班均 → 无短板
    expect(zhaoliu.weak).toBeNull();
  });

  it('只有一次考试时 vsPrev 全 null、prevExam null', async () => {
    const res = await request(app).get('/api/exam/exam1').expect(200);
    expect(res.body.analysis.prevExam).toBeNull();
    for (const s of res.body.analysis.students) {
      expect(s.vsPrev).toBeNull();
    }
  });

  it('exam2 的 prevExam 指向 exam1（日期最近的前一次）', async () => {
    const res = await request(app).get('/api/exam/exam2').expect(200);
    expect(res.body.analysis.prevExam).toEqual({ id: 'exam1', name: '三月月考', date: '2026-03-01' });
  });

  it('不存在的考试返回 404', async () => {
    await request(app).get('/api/exam/exam_没有').expect(404);
  });
});

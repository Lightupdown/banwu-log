// 成绩分析：并列名次 + 跨科目总分可比性 —— 新增文件，不改动既有测试。
//
// 这两个问题都是导入第一次「单科周测」时才暴露出来的（此前系统里只有 7 科的中考）：
//   1. 82 分两个人，学校发的表里班次都是 7，系统给 7 和 8 —— 老师一对就以为算错了
//   2. 拿单科周测的总分去减 7 科中考的总分 = -515.5，前端直接显示，看着像全班暴跌
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedToken = process.env.ACCESS_TOKEN;

beforeEach(async () => {
  delete process.env.ACCESS_TOKEN;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-examrank-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedToken !== undefined) process.env.ACCESS_TOKEN = savedToken;
});

async function writeJsonFile(rel: string, data: unknown) {
  const full = path.join(tmpDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, JSON.stringify(data, null, 2), 'utf-8');
}

async function seedExam(id: string, name: string, date: string, subjects: string[], scores: Record<string, Record<string, number>>) {
  await writeJsonFile(`成绩/${id}.json`, { id, name, date, subjects, scores, createdAt: `${date}T00:00:00.000Z` });
}

describe('并列同名次（竞赛式排名）', () => {
  it('同分共享名次且下一名跳号 —— 与学校发的成绩表一致', async () => {
    // 班上 5 人：90 / 82 / 82 / 81 / 70
    await seedExam('e1', '数学周测', '2026-09-19', ['数学'], {
      甲: { 数学: 90 }, 乙: { 数学: 82 }, 丙: { 数学: 82 }, 丁: { 数学: 81 }, 戊: { 数学: 70 },
    });
    const a = (await request(app).get('/api/exam/e1').expect(200)).body.analysis;
    const rank = Object.fromEntries(a.students.map((s: any) => [s.name, s.rank]));

    expect(rank.甲).toBe(1);
    expect(rank.乙).toBe(2);
    expect(rank.丙, '同分应与乙并列第 2').toBe(2);
    expect(rank.丁, '并列后下一名要跳号 → 第 4').toBe(4);
    expect(rank.戊).toBe(5);
  });

  it('三人同分共享同一名次', async () => {
    await seedExam('e2', '数学', '2026-09-19', ['数学'], {
      A: { 数学: 80 }, B: { 数学: 80 }, C: { 数学: 80 }, D: { 数学: 79 },
    });
    const a = (await request(app).get('/api/exam/e2').expect(200)).body.analysis;
    const rank = Object.fromEntries(a.students.map((s: any) => [s.name, s.rank]));
    expect([rank.A, rank.B, rank.C]).toEqual([1, 1, 1]);
    expect(rank.D).toBe(4);
  });

  it('学生详情里的历次名次也是并列同名次', async () => {
    await writeJsonFile('配置/学生名单.json', [{ name: '丙' }, { name: '甲' }, { name: '乙' }]);
    await seedExam('e3', '数学', '2026-09-19', ['数学'], {
      甲: { 数学: 90 }, 乙: { 数学: 82 }, 丙: { 数学: 82 },
    });
    const detail = (await request(app).get('/api/student/丙').expect(200)).body;
    const exam = detail.exams.find((e: any) => e.id === 'e3');
    expect(exam.rank, '丙与乙同为 82 分，应并列第 2').toBe(2);
    expect(exam.classSize).toBe(3);
  });

  it('不同分数仍然严格按分数排（没被并列逻辑改坏）', async () => {
    await seedExam('e4', '数学', '2026-09-19', ['数学'], {
      A: { 数学: 100 }, B: { 数学: 99 }, C: { 数学: 98 },
    });
    const a = (await request(app).get('/api/exam/e4').expect(200)).body.analysis;
    expect(a.students.map((s: any) => s.rank)).toEqual([1, 2, 3]);
  });
});

describe('跨科目时总分不可比（不给假数字）', () => {
  it('7 科中考 vs 单科数学周测：总分对比为 null，并标记不可比', async () => {
    await seedExam('zhongkao', '中考', '2026-06-14',
      ['语文', '数学', '英语', '物理', '化学', '生物', '历史'], {
        甲: { 语文: 100, 数学: 106, 英语: 110, 物理: 90, 化学: 88, 生物: 85, 历史: 80 },
      });
    await seedExam('e1', '数学周测', '2026-09-19', ['数学'], { 甲: { 数学: 92 } });

    const a = (await request(app).get('/api/exam/e1').expect(200)).body.analysis;
    const st = a.students.find((s: any) => s.name === '甲');

    expect(a.totalsComparable, '科目不同 → 整体不可比').toBe(false);
    expect(st.vsPrev.total, '不能把 92 - 621.5 这种数字给出去').toBeNull();
    expect(st.vsPrev.totalComparable).toBe(false);
    // 但单科分差是有意义的，必须保留
    expect(st.vsPrev.subjects.数学).toBe(92 - 106);
  });

  it('两次考试科目完全一致时，总分照常可比', async () => {
    await seedExam('p1', '第一次月考', '2026-09-01', ['语文', '数学'], {
      甲: { 语文: 80, 数学: 90 },
    });
    await seedExam('p2', '第二次月考', '2026-09-19', ['语文', '数学'], {
      甲: { 语文: 85, 数学: 88 },
    });
    const a = (await request(app).get('/api/exam/p2').expect(200)).body.analysis;
    const st = a.students.find((s: any) => s.name === '甲');
    expect(a.totalsComparable).toBe(true);
    expect(st.vsPrev.total).toBe(3);            // (85+88) - (80+90)
    expect(st.vsPrev.subjects).toEqual({ 语文: 5, 数学: -2 });
  });

  it('科目顺序不同但集合相同 → 仍可比（顺序不该影响判断）', async () => {
    await seedExam('p1', 'A', '2026-09-01', ['数学', '语文'], { 甲: { 语文: 80, 数学: 90 } });
    await seedExam('p2', 'B', '2026-09-19', ['语文', '数学'], { 甲: { 语文: 85, 数学: 88 } });
    const a = (await request(app).get('/api/exam/p2').expect(200)).body.analysis;
    expect(a.totalsComparable).toBe(true);
    expect(a.students[0].vsPrev.total).toBe(3);
  });

  it('科目数量不同（少一科）也算不可比', async () => {
    await seedExam('p1', 'A', '2026-09-01', ['语文', '数学', '英语'], { 甲: { 语文: 80, 数学: 90, 英语: 70 } });
    await seedExam('p2', 'B', '2026-09-19', ['语文', '数学'], { 甲: { 语文: 85, 数学: 88 } });
    const a = (await request(app).get('/api/exam/p2').expect(200)).body.analysis;
    expect(a.totalsComparable).toBe(false);
    expect(a.students[0].vsPrev.total).toBeNull();
  });

  it('首次考试（没有上一次）不受影响', async () => {
    await seedExam('only', '数学周测', '2026-09-19', ['数学'], { 甲: { 数学: 92 } });
    const a = (await request(app).get('/api/exam/only').expect(200)).body.analysis;
    expect(a.prevExam).toBeNull();
    expect(a.students[0].vsPrev).toBeNull();
    expect(a.students[0].rank).toBe(1);
  });
});

describe('真实场景回归：中考之后的第一场单科周测', () => {
  it('名次并列正确，且总分列不会出现 -515.5 这类假数字', async () => {
    // 造一个与线上一致的场景：中考 7 科在前，数学周测在后，含并列
    await seedExam('zhongkao', '中考', '2026-06-14', ['语文', '数学'], {
      孙小川: { 语文: 100, 数学: 106 }, 吴小杰: { 语文: 90, 数学: 110 }, 冯小涵: { 语文: 95, 数学: 110 },
    });
    await seedExam('e1', '数学周测（9.19）', '2026-09-19', ['数学'], {
      孙小川: { 数学: 92 }, 吴小杰: { 数学: 82 }, 冯小涵: { 数学: 82 },
    });
    const a = (await request(app).get('/api/exam/e1').expect(200)).body.analysis;

    const byName = Object.fromEntries(a.students.map((s: any) => [s.name, s]));
    expect(byName.孙小川.rank).toBe(1);
    expect(byName.吴小杰.rank).toBe(2);
    expect(byName.冯小涵.rank, '两人同为 82 分应并列').toBe(2);

    for (const s of a.students) {
      expect(s.vsPrev.total, `${s.name} 不该拿到跨科目的总分差`).toBeNull();
      expect(Number.isFinite(s.vsPrev.subjects.数学)).toBe(true); // 单科差仍要在
    }
  });
});

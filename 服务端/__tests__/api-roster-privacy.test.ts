// 名单隐私与「整表覆盖」兜底 —— 新增文件，不改动既有测试。
//
// 背景：2026-10-09 按要求取消了登录口令（局域网自用）。免密之后 /api/roster 变成
// 全网可读，而它原先**原样吐出名单文件**，里面带着全班 50 人的身份证号 —— 而界面
// 从来不显示这个字段。于是要把它从接口里去掉。
//
// 但直接去掉会踩一个数据丢失的坑：前端「添加学生」是
//   GET /api/roster → push 一个新学生 → POST /api/roster/import（整表覆盖写）
// 一旦 GET 不再返回 idCard，加一个学生就会把全班的身份证号一次抹掉。
// 所以两组测试必须一起看：光有「不返回」不够，还得有「抹不掉」。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;

const savedToken = process.env.ACCESS_TOKEN;

const FULL_ENTRY = {
  name: '张小明',
  gender: '男',
  seat: '3',
  studentId: '26010000000001',   // 中考准考证号（字段名历史遗留叫 studentId）
  idCard: '000000200001010000',
  birthday: '08-15',
  juniorSchool: '某初中',
  origin: '本地',
  address: '某路 1 号',
  contactPhone: '13800000000',
  parent1Role: '母亲',
  parent1Phone: '13900000000',
};

beforeEach(async () => {
  delete process.env.ACCESS_TOKEN;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-rosterpriv-'));
  app = createApp(tmpDir);
  await writeJsonFile('配置/学生名单.json', [
    { ...FULL_ENTRY },
    { ...FULL_ENTRY, name: '李小红', idCard: '000000200002020000', studentId: '26010000000003' },
  ]);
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
async function readRosterFile(): Promise<any[]> {
  return JSON.parse(await fs.readFile(path.join(tmpDir, '配置/学生名单.json'), 'utf-8'));
}

describe('身份证号不再通过接口外泄', () => {
  it('/api/roster 不返回 idCard，但其它字段一个不少', async () => {
    const list = (await request(app).get('/api/roster').expect(200)).body;
    expect(list).toHaveLength(2);
    for (const s of list) {
      expect(s.idCard, `${s.name} 不该返回身份证号`).toBeUndefined();
      // 别把别的字段误删了
      expect(s.name).toBeTruthy();
      expect(s.studentId).toBeTruthy();
      expect(s.birthday).toBeTruthy();
      expect(s.contactPhone).toBeTruthy();
      expect(s.parent1Phone).toBeTruthy();
    }
  });

  it('学生详情的 JSON 里也没有身份证号', async () => {
    const detail = await request(app).get('/api/student/张小明').expect(200);
    expect(JSON.stringify(detail.body)).not.toContain(FULL_ENTRY.idCard);
  });

  it('数据文件里仍然保留身份证号（只是不通过接口返回）', async () => {
    await request(app).get('/api/roster').expect(200);
    const raw = await readRosterFile();
    expect(raw[0].idCard).toBe(FULL_ENTRY.idCard);
  });
});

describe('整表覆盖写入不会抹掉客户端没给的字段', () => {
  it('★ 前端添加学生的真实流程：GET(无 idCard) → push → POST import，身份证号必须还在', async () => {
    // 完全照 students.js addStudent() 的写法来
    const roster = (await request(app).get('/api/roster').expect(200)).body;
    roster.push({ name: '新同学', studentId: '', gender: '女', birthday: '01-01', seat: '' });
    await request(app).post('/api/roster/import').send({ students: roster }).expect(200);

    const raw = await readRosterFile();
    expect(raw).toHaveLength(3);
    expect(raw.find(s => s.name === '张小明')?.idCard, '加一个学生不该抹掉别人的身份证号').toBe(FULL_ENTRY.idCard);
    expect(raw.find(s => s.name === '李小红')?.idCard).toBe('000000200002020000');
    // 原有字段同样要留住
    expect(raw.find(s => s.name === '张小明')?.juniorSchool).toBe('某初中');
    expect(raw.find(s => s.name === '张小明')?.address).toBe('某路 1 号');
    // 新同学正常写入
    expect(raw.find(s => s.name === '新同学')?.gender).toBe('女');
  });

  it('import 允许真正修改字段（给了值就覆盖）', async () => {
    const roster = (await request(app).get('/api/roster').expect(200)).body;
    roster[0].gender = '女';
    roster[0].birthday = '12-31';
    await request(app).post('/api/roster/import').send({ students: roster }).expect(200);
    const raw = await readRosterFile();
    expect(raw[0].gender).toBe('女');
    expect(raw[0].birthday).toBe('12-31');
  });

  it('import 里没提到的人会被删除（整表语义保留，不是只增不减）', async () => {
    await request(app).post('/api/roster/import').send({
      students: [{ name: '张小明', gender: '男' }],
    }).expect(200);
    const raw = await readRosterFile();
    expect(raw).toHaveLength(1);
    expect(raw[0].name).toBe('张小明');
    expect(raw[0].idCard, '留下的那个人仍应保住身份证号').toBe(FULL_ENTRY.idCard);
  });

  it('import 传非数组仍被拒（历史加固不能退）', async () => {
    await request(app).post('/api/roster/import').send({ students: { evil: 1 } }).expect(400);
    await request(app).post('/api/roster/import').send({}).expect(400);
    expect(await readRosterFile()).toHaveLength(2);
  });

  it('Excel 上传只有姓名列时，学号/生日/联系方式/家访字段不会被清空', async () => {
    const XLSX = await import('xlsx');
    const sheet = XLSX.utils.aoa_to_sheet([['姓名'], ['张小明'], ['李小红'], ['新同学']]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, '名单');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    await request(app).post('/api/roster/upload')
      .attach('file', buf, 'roster.xlsx')
      .expect(200);

    const raw = await readRosterFile();
    expect(raw).toHaveLength(3);
    const he = raw.find(s => s.name === '张小明');
    expect(he?.idCard).toBe(FULL_ENTRY.idCard);
    expect(he?.studentId).toBe(FULL_ENTRY.studentId);
    expect(he?.birthday).toBe('08-15');
    expect(he?.contactPhone).toBe('13800000000');
    expect(he?.juniorSchool).toBe('某初中');
    expect(he?.gender, '表格里没有性别列，不该把原有性别清掉').toBe('男');
    // 表格里的新同学照样能加进来
    expect(raw.find(s => s.name === '新同学')).toBeTruthy();
  });

  it('Excel 上传给出了性别列时会正常覆盖', async () => {
    const XLSX = await import('xlsx');
    const sheet = XLSX.utils.aoa_to_sheet([['姓名', '性别'], ['张小明', '女']]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, '名单');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    await request(app).post('/api/roster/upload').attach('file', buf, 'r.xlsx').expect(200);
    const raw = await readRosterFile();
    expect(raw[0].gender).toBe('女');
    expect(raw[0].idCard).toBe(FULL_ENTRY.idCard);
  });

  it('单条编辑（PUT）不受影响，仍可把字段清空', async () => {
    await request(app).put('/api/roster/张小明').send({ gender: '', birthday: '' }).expect(200);
    const raw = await readRosterFile();
    expect(raw[0].gender, 'PUT 是明确的单字段编辑，空串就该清空').toBe('');
    expect(raw[0].birthday).toBe('');
    expect(raw[0].idCard, '没提交的字段依然保留').toBe(FULL_ENTRY.idCard);
  });

  it('批量加名字（/batch）是读-合并-写，不受影响', async () => {
    const r = await request(app).post('/api/roster/batch').send({ text: '新甲\n新乙' }).expect(200);
    expect(r.body.added).toBe(2);
    const raw = await readRosterFile();
    expect(raw).toHaveLength(4);
    expect(raw.find(s => s.name === '张小明')?.idCard).toBe(FULL_ENTRY.idCard);
  });
});

// 2026-07-27 可用性批次新增用例：留痕分页、积分预设、学生信息编辑
// 只新增，不改动 api.test.ts 里任何旧用例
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

// 直接写记录文件做种子，避免走 POST 触发 AI 分析
async function seedRecords(count: number, category = '其他') {
  await fs.mkdir(path.join(tmpDir, '原始记录'), { recursive: true });
  const records = [];
  for (let i = 0; i < count; i++) {
    const ts = `2024-06-01T08:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`;
    records.push({
      id: `r_seed_${i}`, text: `第${i}条`, time: ts, tags: [], students: [],
      category, hidden: false, edited: false, analyzed: true, photos: [],
      createdAt: ts, updatedAt: ts,
    });
  }
  await fs.writeFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), JSON.stringify(records));
}

// ─── GET /api/records 分页（任务 1）─────────────────────────────

describe('GET /api/records 分页', () => {
  it('不传参数时返回全量，行为与旧版一致', async () => {
    await seedRecords(120);
    const res = await request(app).get('/api/records').expect(200);
    expect(res.body).toHaveLength(120);
    expect(res.body[0].id).toBe('r_seed_119'); // 倒序
  });

  it('offset/limit 切片正确且能拼回全量', async () => {
    await seedRecords(120);
    const p1 = await request(app).get('/api/records?offset=0&limit=50').expect(200);
    const p2 = await request(app).get('/api/records?offset=50&limit=50').expect(200);
    const p3 = await request(app).get('/api/records?offset=100&limit=50').expect(200);
    expect(p1.body).toHaveLength(50);
    expect(p2.body).toHaveLength(50);
    expect(p3.body).toHaveLength(20);
    expect(p1.body[0].id).toBe('r_seed_119');
    expect(p1.body[49].id).toBe('r_seed_70');
    expect(p2.body[0].id).toBe('r_seed_69');
    expect(p3.body[19].id).toBe('r_seed_0');
    const stitched = [...p1.body, ...p2.body, ...p3.body].map((r: any) => r.id);
    const full = (await request(app).get('/api/records').expect(200)).body.map((r: any) => r.id);
    expect(stitched).toEqual(full);
  });

  it('offset 超出范围返回空数组而不是报错', async () => {
    await seedRecords(10);
    const res = await request(app).get('/api/records?offset=999&limit=50').expect(200);
    expect(res.body).toEqual([]);
  });

  it('坏参数不返回 500：limit=abc / offset=xyz 按忽略处理', async () => {
    await seedRecords(10);
    const bad1 = await request(app).get('/api/records?limit=abc').expect(200);
    expect(bad1.body).toHaveLength(10);
    const bad2 = await request(app).get('/api/records?offset=xyz&limit=5').expect(200);
    expect(bad2.body).toHaveLength(5);
    const bad3 = await request(app).get('/api/records?limit=-3').expect(200);
    expect(bad3.body).toHaveLength(10);
  });

  it('category 过滤与分页同时生效', async () => {
    await seedRecords(10, '行为');
    await fs.writeFile(
      path.join(tmpDir, '原始记录', '2024-06-02.json'),
      JSON.stringify([{
        id: 'r_other', text: '其他类', time: '2024-06-02T08:00:00Z', tags: [], students: [],
        category: '学习', hidden: false, edited: false, analyzed: true, photos: [],
        createdAt: '2024-06-02T08:00:00Z', updatedAt: '2024-06-02T08:00:00Z',
      }])
    );
    const res = await request(app).get('/api/records?category=' + encodeURIComponent('行为') + '&limit=50').expect(200);
    expect(res.body).toHaveLength(10);
    expect(res.body.every((r: any) => r.category === '行为')).toBe(true);
  });

  it('q 关键词搜索与分页同时生效（文本与学生名都匹配）', async () => {
    await fs.mkdir(path.join(tmpDir, '原始记录'), { recursive: true });
    const mk = (id: string, text: string, students: string[], i: number) => ({
      id, text, time: `2024-06-01T08:00:0${i}Z`, tags: [], students,
      category: '其他', hidden: false, edited: false, analyzed: true, photos: [],
      createdAt: `2024-06-01T08:00:0${i}Z`, updatedAt: `2024-06-01T08:00:0${i}Z`,
    });
    await fs.writeFile(path.join(tmpDir, '原始记录', '2024-06-01.json'), JSON.stringify([
      mk('r1', '张三上课积极', [], 1),
      mk('r2', '课间操情况', ['张三'], 2),
      mk('r3', '李四迟到', [], 3),
    ]));
    const res = await request(app).get('/api/records?q=' + encodeURIComponent('张三') + '&limit=50').expect(200);
    expect(res.body.map((r: any) => r.id).sort()).toEqual(['r1', 'r2']);
  });
});

// ─── /api/rules 积分预设（任务 4）───────────────────────────────

describe('/api/rules 积分预设', () => {
  it('规则文件不存在时返回默认 12 项预设', async () => {
    const res = await request(app).get('/api/rules').expect(200);
    expect(res.body.deductionThreshold).toBe(10);
    expect(res.body.presets.deduct).toHaveLength(6);
    expect(res.body.presets.add).toHaveLength(6);
    expect(res.body.presets.deduct.map((p: any) => p.label)).toContain('迟到');
  });

  it('无 presets 字段的旧规则文件：GET 补默认预设，且不改写磁盘文件', async () => {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    const file = path.join(tmpDir, '配置', '积分规则.json');
    await fs.writeFile(file, JSON.stringify({ deductionThreshold: 8, enabled: false }));
    const res = await request(app).get('/api/rules').expect(200);
    expect(res.body.deductionThreshold).toBe(8);
    expect(res.body.enabled).toBe(false);
    expect(res.body.presets.add).toHaveLength(6);
    const onDisk = JSON.parse(await fs.readFile(file, 'utf-8'));
    expect(onDisk.presets).toBeUndefined();
  });

  it('PUT 自定义预设后 GET 原样返回', async () => {
    const custom = {
      deductionThreshold: 5,
      enabled: true,
      presets: {
        deduct: [{ label: '没带红领巾', points: 1 }],
        add: [{ label: '主动擦黑板', points: 1 }, { label: '拾金不昧', points: 5 }],
      },
    };
    await request(app).put('/api/rules').send(custom).expect(200);
    const res = await request(app).get('/api/rules').expect(200);
    expect(res.body.presets).toEqual(custom.presets);
    expect(res.body.deductionThreshold).toBe(5);
  });
});

// ─── 学生信息编辑（任务 5，复用 PUT /api/roster/:name）───────────

describe('PUT /api/roster/:name 学生信息编辑', () => {
  async function seedRoster() {
    await fs.mkdir(path.join(tmpDir, '配置'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '配置', '学生名单.json'),
      JSON.stringify([{ name: '张三', gender: '男', seat: '' }, { name: '李四', gender: '女', seat: '' }])
    );
  }

  it('更新学号/性别/生日并写回名单文件', async () => {
    await seedRoster();
    await request(app)
      .put('/api/roster/' + encodeURIComponent('张三'))
      .send({ studentId: '202401', gender: '男', birthday: '03-15' })
      .expect(200);
    const roster = (await request(app).get('/api/roster').expect(200)).body;
    const zs = roster.find((s: any) => s.name === '张三');
    expect(zs.studentId).toBe('202401');
    expect(zs.birthday).toBe('03-15');
    const ls = roster.find((s: any) => s.name === '李四');
    expect(ls.gender).toBe('女'); // 其他学生不受影响
  });

  it('编辑不存在的学生返回 404', async () => {
    await seedRoster();
    await request(app)
      .put('/api/roster/' + encodeURIComponent('不存在'))
      .send({ studentId: '01' })
      .expect(404);
  });

  it('生日改成今天后 /api/today 的 birthdays 含该生，改回后消失', async () => {
    await seedRoster();
    const p = (n: number) => String(n).padStart(2, '0');
    const d = new Date();
    const mmdd = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    await request(app)
      .put('/api/roster/' + encodeURIComponent('张三'))
      .send({ birthday: mmdd })
      .expect(200);
    const today1 = (await request(app).get('/api/today').expect(200)).body;
    expect(today1.birthdays).toContain('张三');
    // 改回
    await request(app)
      .put('/api/roster/' + encodeURIComponent('张三'))
      .send({ birthday: '' })
      .expect(200);
    const today2 = (await request(app).get('/api/today').expect(200)).body;
    expect(today2.birthdays).not.toContain('张三');
  });
});

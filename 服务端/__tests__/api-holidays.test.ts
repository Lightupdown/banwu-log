// 节假日倒计时（今日页）—— 新增文件，不改动既有测试。
//
// 日期正确性是这个功能的全部价值：差一天就很尴尬。所以这里除了测接口行为，
// 还把「内置表里的日期本身是不是对的」钉住 —— 2026 那两个来自国务院通知，
// 一旦有人手滑改错，测试立刻红。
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
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-holiday-'));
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

describe('节假日接口', () => {
  it('返回按日期升序的列表，且内置表包含核对过的官方日期', async () => {
    const res = await request(app).get('/api/holidays').expect(200);
    const list = res.body.holidays as { name: string; date: string }[];
    expect(list.length).toBeGreaterThan(5);

    // 升序
    const dates = list.map(h => h.date);
    expect(dates).toEqual([...dates].sort());

    // 2026 中秋/国庆 = 国务院办公厅《关于 2026 年部分节假日安排的通知》
    expect(list).toContainEqual({ name: '中秋节', date: '2026-09-25' });
    expect(list).toContainEqual({ name: '国庆节', date: '2026-10-01' });

    // 2027 农历节日 = 香港天文台对照表（方法已用 2026 官方通知反向校验）
    expect(list).toContainEqual({ name: '春节', date: '2027-02-06' });
    expect(list).toContainEqual({ name: '端午节', date: '2027-06-09' });
    expect(list).toContainEqual({ name: '中秋节', date: '2027-09-15' });
    expect(list).toContainEqual({ name: '元旦', date: '2027-01-01' });
    expect(list).toContainEqual({ name: '劳动节', date: '2027-05-01' });
    expect(list).toContainEqual({ name: '清明节', date: '2027-04-05' });
  });

  it('配置/节假日.json 能追加假期（寒暑假就靠它）', async () => {
    await writeJsonFile('配置/节假日.json', [
      { name: '寒假', date: '2027-01-23' },
      { name: '暑假', date: '2027-07-10' },
    ]);
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    expect(list).toContainEqual({ name: '寒假', date: '2027-01-23' });
    expect(list).toContainEqual({ name: '暑假', date: '2027-07-10' });
    const dates = list.map((h: any) => h.date);
    expect(dates).toEqual([...dates].sort());
  });

  it('同一天以文件里的为准（老师自己填的优先于内置）', async () => {
    await writeJsonFile('配置/节假日.json', [{ name: '校庆放假', date: '2026-10-01' }]);
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    const hit = list.filter((h: any) => h.date === '2026-10-01');
    expect(hit).toHaveLength(1);
    expect(hit[0].name).toBe('校庆放假');
  });

  it('文件里的垃圾条目被忽略，不会污染列表', async () => {
    await writeJsonFile('配置/节假日.json', [
      { name: '缺日期' },
      { name: '', date: '2027-03-01' },
      { name: '日期格式错', date: '2027/03/02' },
      { name: '不存在的日期', date: '2027-13-45' },
      'not-an-object',
      null,
      { name: '有效的', date: '2027-03-03' },
    ]);
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    expect(list).toContainEqual({ name: '有效的', date: '2027-03-03' });
    expect(list.filter((h: any) => h.date.startsWith('2027-03'))).toHaveLength(1);
  });

  it('文件内容是对象而不是数组时也不报错', async () => {
    await writeJsonFile('配置/节假日.json', { evil: 1 } as any);
    await request(app).get('/api/holidays').expect(200);
  });
});

describe('下一个假期的算法（前端那段逻辑的服务端对照）', () => {
  // 前端在 today.js 里自己算「下一个」，这里用同样的规则验证边界：
  // 当天算「就是今天」（days >= 0 保留），过去的丢掉。
  function nextHoliday(list: { name: string; date: string }[], todayStr: string) {
    const mid = new Date(todayStr + 'T00:00:00');
    return list
      .map(h => ({ ...h, days: Math.round((new Date(h.date + 'T00:00:00').getTime() - mid.getTime()) / 86400000) }))
      .filter(h => h.days >= 0)
      .sort((a, b) => a.days - b.days)[0] || null;
  }

  it('2026-09-21 看，下一个是 4 天后的中秋节', async () => {
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    const n = nextHoliday(list, '2026-09-21');
    expect(n).toMatchObject({ name: '中秋节', date: '2026-09-25', days: 4 });
  });

  it('节日当天返回 0 天（前端显示「今天就是」）', async () => {
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    expect(nextHoliday(list, '2026-10-01')).toMatchObject({ name: '国庆节', days: 0 });
  });

  it('国庆当天从列表里看，下一个是元旦', async () => {
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    const n = nextHoliday(list, '2026-10-02');
    expect(n).toMatchObject({ name: '元旦', date: '2027-01-01' });
  });

  it('列表里所有日期都过去了 → 返回 null（前端据此隐藏卡片）', async () => {
    const list = (await request(app).get('/api/holidays').expect(200)).body.holidays;
    expect(nextHoliday(list, '2028-01-01')).toBeNull();
  });
});

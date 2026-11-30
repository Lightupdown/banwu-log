// 数据完整性：损坏文件隔离 + 原子写 —— 新增文件，不改动既有测试。
//
// 背景（服务端审计发现）：
//   readJson 原本是 `try { JSON.parse(...) } catch { return fallback }`，
//   文件存在但内容损坏（写到一半断电、进程被杀、磁盘故障）时会被**静默当成空数组**，
//   紧接着的下一次保存就把残留字节整段覆盖 → 当天数据永久消失。
//   writeJson 原本是「原地截断再写」，正是产生半截文件的原因。
//
// 修法：readJson 检测到损坏时先把坏文件改名隔离留证并记入 dataCorruptions；
//       writeJson 改为「临时文件 + rename」原子替换。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createApp } from '../index';

let tmpDir: string;
let app: ReturnType<typeof createApp>;
const savedDeepseek = process.env.DEEPSEEK_API_KEY;
const savedOpenai = process.env.OPENAI_API_KEY;

beforeEach(async () => {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'class-dataintegrity-test-'));
  app = createApp(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedDeepseek;
  if (savedOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedOpenai;
});

describe('损坏的 JSON 不会被静默当成空数据', () => {
  it('记录文件损坏时：隔离留证 + 上报计数，且不崩溃', async () => {
    const dir = path.join(tmpDir, '原始记录');
    await fs.mkdir(dir, { recursive: true });
    const corrupt = path.join(dir, '2026-01-01.json');
    await fs.writeFile(corrupt, '[{"id":"r_1","text":"半截文', 'utf-8'); // 故意截断

    await request(app).get('/api/records').expect(200); // 不抛异常

    const files = await fs.readdir(dir);
    expect(files.some((f) => f.includes('.corrupt-'))).toBe(true);   // 坏文件被保留下来了
    expect(files.includes('2026-01-01.json')).toBe(false);           // 且已从原位移走

    const stats = await request(app).get('/api/stats').expect(200);
    expect(stats.body.corruptFiles).toBe(1);                         // 损坏对使用者可见
  });

  it('损坏文件被隔离后，新记录写入不会连带覆盖它', async () => {
    const dir = path.join(tmpDir, '原始记录');
    await fs.mkdir(dir, { recursive: true });
    const corrupt = path.join(dir, '2026-01-01.json');
    const originalBytes = '[{"id":"r_keep_me","text":"这条不能被弄丢"}]'.slice(0, 20);
    await fs.writeFile(corrupt, originalBytes, 'utf-8');

    await request(app).get('/api/records').expect(200);
    await request(app).post('/api/record').send({ text: '新记录' }).expect(200);

    // 原始字节必须还找得到（被隔离而非删除）
    const files = await fs.readdir(dir);
    const quarantined = files.find((f) => f.includes('.corrupt-'));
    expect(quarantined).toBeTruthy();
    const kept = await fs.readFile(path.join(dir, quarantined!), 'utf-8');
    expect(kept).toBe(originalBytes);
  });

  it('文件不存在时仍然静默用默认值（不能把「首次使用」也报成损坏）', async () => {
    const stats = await request(app).get('/api/stats').expect(200);
    expect(stats.body.corruptFiles).toBe(0);
  });
});

describe('写入是原子替换', () => {
  it('保存后不残留临时文件', async () => {
    await request(app).post('/api/record').send({ text: '一条记录' }).expect(200);
    const files = await fs.readdir(path.join(tmpDir, '原始记录'));
    expect(files.some((f) => f.includes('.tmp-'))).toBe(false);
  });

  it('多次写入后文件仍是合法 JSON 数组', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/record').send({ text: `第 ${i} 条` }).expect(200);
    }
    const files = (await fs.readdir(path.join(tmpDir, '原始记录'))).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const raw = await fs.readFile(path.join(tmpDir, '原始记录', f), 'utf-8');
      expect(Array.isArray(JSON.parse(raw))).toBe(true);
    }
  });
});

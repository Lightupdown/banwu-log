// 一次性补分析脚本：重跑 AI 失效期间积压的历史记录
// 用法: npx tsx 服务端/backfill-analysis.ts [--dry-run]
// 只处理未 analyzed 且未隐藏的记录，跑完后从全部记录重建学生档案统计
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { analyzeText, aiConfigured } from './ai';

const DATA = process.env.DATA_DIR || path.join(__dirname, '..');
const 原始记录 = path.join(DATA, '原始记录');
const 学生档案 = path.join(DATA, '学生档案');
const 配置 = path.join(DATA, '配置');
const DRY_RUN = process.argv.includes('--dry-run');
const INTERVAL_MS = 200;

interface JournalRecord {
  id: string;
  text: string;
  time: string;
  tags: string[];
  students: string[];
  category: string;
  hidden: boolean;
  edited: boolean;
  analyzed?: boolean;
  photos: string[];
  createdAt: string;
  updatedAt: string;
}

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(p, 'utf-8')); } catch { return fallback; }
}
async function writeJson(p: string, data: unknown) {
  await fs.writeFile(p, JSON.stringify(data, null, 2), 'utf-8');
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  if (!aiConfigured()) {
    console.error('未配置 DEEPSEEK_API_KEY / OPENAI_API_KEY，无法分析');
    process.exit(1);
  }

  const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
  const names = roster.map(s => s.name);
  console.log(`数据目录: ${DATA}`);
  console.log(`名单: ${names.length} 人`);

  const files = (await fs.readdir(原始记录)).filter(f => f.endsWith('.json')).sort();

  // 第一遍：统计待分析数量
  let pending = 0, total = 0;
  for (const f of files) {
    const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
    for (const r of records) {
      if (r.hidden || !r.text) continue;
      total++;
      if (!r.analyzed) pending++;
    }
  }
  console.log(`共 ${total} 条记录，待分析 ${pending} 条${DRY_RUN ? '（dry-run，不执行）' : ''}`);
  if (DRY_RUN || pending === 0) return;

  // 第二遍：逐条分析
  let done = 0, failed = 0;
  for (const f of files) {
    const file = path.join(原始记录, f);
    const records = await readJson<JournalRecord[]>(file, []);
    let changed = false;
    for (const r of records) {
      if (r.hidden || !r.text || r.analyzed) continue;
      // 有历史分析痕迹的（学生或分类非"其他"）直接标记，不再调 AI
      if (r.students?.length || (r.category && r.category !== '其他')) {
        r.analyzed = true;
        changed = true;
        done++;
        continue;
      }
      const result = await analyzeText(r.text, names);
      if (result) {
        r.students = result.students;
        r.category = result.category;
        r.tags = result.tags;
        r.analyzed = true;
        r.updatedAt = new Date().toISOString();
        changed = true;
        done++;
      } else {
        failed++;
      }
      if ((done + failed) % 20 === 0) console.log(`进度: ${done + failed}/${pending}`);
      await sleep(INTERVAL_MS);
    }
    if (changed) await writeJson(file, records);
  }
  console.log(`分析完成: 成功 ${done}，失败 ${failed}`);

  // 重建学生档案统计（从全部记录重算，保留已有的 class/summary）
  console.log('重建学生档案...');
  const profiles = new Map<string, { name: string; class: string; tags: Record<string, number>; summary: string; recordCount: number; lastMentioned: string }>();
  for (const f of files) {
    const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
    for (const r of records) {
      if (r.hidden) continue;
      for (const name of r.students || []) {
        if (!profiles.has(name)) {
          const existing = await readJson<any>(path.join(学生档案, `${name}.json`), {});
          profiles.set(name, {
            name,
            class: existing.class || '',
            tags: {},
            summary: existing.summary || '',
            recordCount: 0,
            lastMentioned: '',
          });
        }
        const p = profiles.get(name)!;
        p.recordCount++;
        if (r.time > p.lastMentioned) p.lastMentioned = r.time;
        if (r.category && r.category !== '其他') {
          p.tags[r.category] = (p.tags[r.category] || 0) + 1;
        }
      }
    }
  }
  await fs.mkdir(学生档案, { recursive: true });
  for (const p of profiles.values()) {
    await writeJson(path.join(学生档案, `${p.name}.json`), p);
  }
  console.log(`档案重建完成: ${profiles.size} 人`);
}

main().catch(e => { console.error(e); process.exit(1); });

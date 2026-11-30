// AI 分析模块：服务端保存记录时自动分析，补分析脚本复用同一逻辑
import 'dotenv/config';
import fs from 'fs/promises';

export interface AnalysisResult {
  students: string[];
  category: string;
  tags: string[];
  summary: string;
  /** AI 判断这条留痕是否需要生成一条待办；null = 不需要（多数记录应该是 null） */
  todo: { text: string; reason: string } | null;
}

// 图片分析的边界（成本与隐私都靠它兜住）
const MAX_PHOTOS = 3;                        // 一次最多送几张图，避免请求体积和费用失控
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;     // 单张上限，超过就跳过（前端通常压到 200~400KB）

// 图片只用于「读出文字信息」，不描述画面、不涉及人脸。
// 这是刻意的取舍：照片里的通知单/成绩单/作业本是有用信息，
// 但学生的面孔、家庭环境等与班务无关，不该被送到云端。
const IMAGE_PROMPT_SUFFIX = `

本条记录附带了图片。请把图片里能读到的**文字信息**（通知单、成绩单、作业本、聊天截图、
黑板板书等）当作记录的补充事实，一并用于判断 students / category / tags。

严格约束：
- 只提取文字信息，不要描述画面内容
- 不要识别、描述或推断图片中人物的身份、外貌、年龄、情绪
- 不要根据图片推断任何与文字无关的结论
- 图片看不清或不含有效信息时，就只依据文字判断`;

const PROMPT = `你是班级管理助手。分析老师的班务记录，返回 JSON。
学生名单：{names}

返回格式：
{"students":["姓名"],"category":"行为|学习|健康|社交|家庭|安全教育|主题班会|学生谈话|心理关注|家长沟通|其他","tags":["标签1","标签2"],"summary":"不超过30字摘要","todo":{"needed":true,"text":"待办内容","reason":"为什么要跟进"}}

todo 字段（判断这条记录**是否还有老师尚未完成、需要后续跟进的具体事项**）：
- 不需要时必须是 null —— 大多数记录都应该是 null。
- 要给的情况：
  * 明确提到某学生需要后续谈话/关注/联系家长/补交/复查/安抚，且**事情还没做**
  * 学生出现**值得老师看一眼的状态信号**：上课睡觉、情绪明显异常、成绩骤降、连续缺课、
    身体不适未处理 —— 这类即使记录里没写「要不要跟进」，本身就是需要跟进的信号
    （实测漏过一条「数学课睡觉，状态一般」，这类要抓住）
- **不要给**的情况（从严，宁可漏也不要凑数）：
  * 纯记录性事实：任免、名单确定、测评结果通报、会议纪要
  * 已经处理完的事：「我找他谈了」「已经通知家长」「已解决」「已安排」
  * 没有具体对象的感慨、总结、反思
  * 日常例行事务；信息不足、说不清要做什么的
- text：不超过 20 字，动词开头，写明对象（例：「找小明聊选科」）
- reason：不超过 15 字，说明为什么要跟进（例：「她说自信心不足」）

注意：
- students 只从名单匹配
- category 只选一个。分类判断示例：
  - 家长来校、家长反映、联系家长、家校沟通 → 家长沟通（不要选"家庭"）
  - 情绪低落、心理压力、焦虑、需要心理疏导 → 心理关注
  - 班会、主题教育活动 → 主题班会
  - 安全提醒、防溺水、交通安全、消防演练 → 安全教育
  - 父母离异、家庭变故、家里添丁等家庭情况 → 家庭
  - 同学矛盾、合作、人缘、集体活动 → 社交
  - 课堂表现、作业、成绩、学习态度 → 学习
  - 纪律、迟到、打闹、违纪 → 行为
  - 生病、受伤、身体不适 → 健康
- tags 可多个`;

export function aiConfigured(): boolean {
  return !!(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
}

// AI 接口地址。默认按 key 推断（DeepSeek / OpenAI），但允许用 AI_BASE_URL 覆盖：
// 一是国内常见用兼容镜像/中转，二是测试可以指向本地假服务端，把「AI 成功分析」这条
// 路径真正跑通（否则它永远是「没能验证」的一块）。
export function resolveBaseURL(): string {
  const override = (process.env.AI_BASE_URL || '').trim();
  if (override) return override.replace(/\/+$/, '');
  return process.env.DEEPSEEK_API_KEY
    ? 'https://api.deepseek.com'
    : 'https://api.openai.com/v1';
}

// ===== 学期评语生成 =====

export interface CommentProfileData {
  name: string;
  summary: string;
  tags: { [tag: string]: number };
  records: { time: string; category: string; text: string }[];
  stats: { leaveCount: number; disciplineCount: number; pointsTotal: number; pointsAdd: number; pointsDeduct: number };
}

const COMMENT_PROMPT = `你是高中班主任，正在为学生写学期评语。根据下面提供的该生真实档案和班务记录，写一段学期评语。

硬性要求（必须全部满足）：
- 严格 150-200 字
- 不要称呼语（不要"XX同学："这样的开头），不要署名，不要日期
- 直接以"你"开头写正文
- 只基于提供的事实写，绝对不许虚构记录里没有的事迹
- 结尾给一条具体可行的建议
- 用第二人称"你"
- 正文中自然地提到一次该学生的姓名（但不能作为开头称呼）
- 直接输出评语正文，不要标题、不要解释、不要 markdown 格式`;

// 口吻三档：formal 期末正式（默认）/ encourage 鼓励为主 / warn 提醒改进
const COMMENT_TONE_GUIDE: Record<string, string> = {
  formal: '基调：期末正式评语，肯定为主、客观全面。',
  encourage: '基调：以肯定和鼓励为主，建议委婉表达；但事实不许粉饰，扣分、违纪等问题照实提及。',
  warn: '基调：侧重指出存在的问题并要求改进，语重心长，但仍须基于事实，不许夸大。',
};

// 评语输出规整：剥掉首行称呼（如"小明同学："）、去 markdown 符号、trim
export function stripCommentText(text: string): string {
  let t = (text || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^[-*]\s+/gm, '');
  const lines = t.split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  if (lines.length && /^.{2,4}(同学)?[，,：:]/.test(lines[0].trim())) lines.shift();
  return lines.join('\n').trim();
}

export async function generateComment(data: CommentProfileData, tone: string = 'formal'): Promise<string | null> {
  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const baseURL = resolveBaseURL();
  const model = process.env.AI_MODEL
    || (process.env.DEEPSEEK_API_KEY ? 'deepseek-flash' : 'gpt-4o-mini');

  const tagLine = Object.entries(data.tags || {}).sort((a, b) => b[1] - a[1])
    .map(([t, c]) => `${t} ${c}次`).join('，') || '暂无';
  const recordLines = data.records.slice(0, 15)
    .map(r => `- ${r.time.slice(0, 10)}【${r.category}】${r.text.slice(0, 80)}`)
    .join('\n') || '暂无记录';
  const s = data.stats;

  const userContent = `学生姓名：${data.name}
综合画像：${data.summary || '暂无'}
类别统计：${tagLine}
积分：总 ${s.pointsTotal}（加分 ${s.pointsAdd} 次，扣分 ${s.pointsDeduct} 次）；请假 ${s.leaveCount} 次；违纪 ${s.disciplineCount} 次
班务记录摘要：
${recordLines}`;

  try {
    const { default: OpenAI } = await import('openai');
    // 必须显式设超时：SDK 默认 10 分钟超时 + 2 次重试，最坏能挂半小时，
    // 期间那条记录一直停在「分析中」。45 秒足够，失败就尽快让用户看到。
    const client = new OpenAI({ apiKey, baseURL, timeout: 45000, maxRetries: 1 });

    const resp = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: COMMENT_PROMPT + '\n' + (COMMENT_TONE_GUIDE[tone] || COMMENT_TONE_GUIDE.formal) },
        { role: 'user', content: userContent }
      ],
      temperature: 0.7
    });

    const text = stripCommentText(resp.choices[0].message.content || '');
    return text || null;
  } catch (e: any) {
    console.error('AI comment generation failed:', e.message);
    return null;
  }
}

// 图片扩展名 → MIME（前端压缩后统一是 jpeg，但历史数据里可能有别的）
function mimeOf(p: string): string {
  const ext = p.toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/jpeg';
}

// 把图片读成 data URL。读不到/超限就跳过 —— 图片是「加分项」，不该因为它失败而丢掉文字分析。
async function loadPhotos(photoPaths: string[]): Promise<string[]> {
  const urls: string[] = [];
  for (const p of photoPaths.slice(0, MAX_PHOTOS)) {
    try {
      const buf = await fs.readFile(p);
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
      urls.push(`data:${mimeOf(p)};base64,${buf.toString('base64')}`);
    } catch { /* 文件不在就跳过 */ }
  }
  return urls;
}

export async function analyzeText(text: string, names: string[], photoPaths: string[] = []): Promise<AnalysisResult | null> {
  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const baseURL = resolveBaseURL();
  // 默认用 deepseek-flash（canonical 名字）。原先写的 deepseek-v4-flash 是别名，
  // 实测会被服务端解析回 deepseek-flash，这里直接写正名，免得哪天别名失效。
  const model = process.env.AI_MODEL
    || (process.env.DEEPSEEK_API_KEY ? 'deepseek-flash' : 'gpt-4o-mini');

  const photoUrls = await loadPhotos(photoPaths);
  const hasImage = photoUrls.length > 0;

  try {
    const { default: OpenAI } = await import('openai');
    // 必须显式设超时：SDK 默认 10 分钟超时 + 2 次重试，最坏能挂半小时，
    // 期间那条记录一直停在「分析中」。45 秒足够，失败就尽快让用户看到。
    const client = new OpenAI({ apiKey, baseURL, timeout: 45000, maxRetries: 1 });

    const systemPrompt = PROMPT.replace('{names}', names.length ? names.join('、') : '（暂无名单，从原文提取姓名）')
      + (hasImage ? IMAGE_PROMPT_SUFFIX : '');

    // 无图片时仍发纯字符串，保持与原行为完全一致；有图片才用内容数组
    const userContent: any = hasImage
      ? [
          { type: 'text', text: text?.trim() ? text : '（本条记录没有文字，信息都在图片里）' },
          ...photoUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
        ]
      : text;

    const resp = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.1
    });

    const result = JSON.parse(resp.choices[0].message.content || '{}');

    // AI 返回的字段类型完全不可信：它可能给字符串、数字、嵌套对象。
    // 这些值会直接进记录文件并参与「按学生名匹配」的循环 —— 比如 students 若是个字符串，
    // 后面 for (const name of r.students) 会逐**字符**迭代，档案统计会莫名其妙地长出单字学生。
    const strArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(s => s.trim()) : [];

    // todo 同样要兜：只有明确 needed === true 且 text 是非空字符串才算数，
    // 其余（null / 缺字段 / 字符串 / 数字）一律当作「不需要」，绝不让畸形数据变成一条待办。
    let todo: AnalysisResult['todo'] = null;
    const rawTodo: any = result?.todo;
    if (rawTodo && typeof rawTodo === 'object' && rawTodo.needed === true) {
      const text = typeof rawTodo.text === 'string' ? rawTodo.text.trim().slice(0, 60) : '';
      if (text) {
        todo = {
          text,
          reason: typeof rawTodo.reason === 'string' ? rawTodo.reason.trim().slice(0, 60) : '',
        };
      }
    }

    return {
      students: strArr(result?.students),
      category: typeof result?.category === 'string' && result.category.trim() ? result.category.trim() : '其他',
      tags: strArr(result?.tags),
      summary: typeof result?.summary === 'string' ? result.summary.trim() : '',
      todo,
    };
  } catch (e: any) {
    console.error('AI analysis failed:', e.message);
    return null;
  }
}

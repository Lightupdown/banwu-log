import 'dotenv/config';
import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { randomUUID, timingSafeEqual } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import multer from 'multer';
import XLSX from 'xlsx';
import { analyzeText, aiConfigured, generateComment, type AnalysisResult } from './ai';

export function createApp(rootOverride?: string) {
  const app = express();

  // ===== async 路由异常兜底（必须在注册任何路由之前）=====
  // Express 4 **不接管 async 路由抛出的 rejection**：既不进错误中间件、也不回响应，
  // 请求就那么悬着直到客户端超时（实测 POST /api/record {"photos":[123]} → curl 拿到 000）；
  // 而 Node 默认的 unhandledRejection 行为是退出进程。
  // 这里把所有路由处理器自动包一层 catch(next)，交给末尾的错误中间件统一回 JSON。
  // 只包 HTTP 动词；4 参的错误中间件（length===4）跳过，否则 Express 认不出它。
  for (const method of ['get', 'post', 'put', 'delete'] as const) {
    const orig = app[method].bind(app);
    (app as any)[method] = (path: any, ...handlers: any[]) =>
      orig(path, ...handlers.map((h: any) =>
        typeof h === 'function' && h.length < 4
          ? (req: any, res: any, next: any) => Promise.resolve(h(req, res, next)).catch(next)
          : h));
  }
  // 允许本机其他页面（DSH Web GUI 插件面板等）跨源调用本服务
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
    next();
  });
  // base64 照片/签名走 JSON body，默认 100kb 限制会导致 413，放宽到 15mb。
  // ⚠️ 注册位置在**鉴权中间件之后**（见文件下方 `app.use(express.json(...))`）：
  // 挂前面的话，任何匿名请求都能让服务端先缓冲并解析 15MB 的 body，
  // 等于在公网上开了一个不需要口令的 CPU/内存消耗入口。

  // ===== 可选口令鉴权 =====
  // 只有设了 ACCESS_TOKEN 才启用；不设 = 原来的行为（局域网自用零门槛，旧测试全部照跑）。
  // 为什么用 Cookie 而不是请求头：前端有 50 多处裸 fetch('/api/...')，Cookie 由浏览器
  // 自动携带，一行前端代码都不用改。跨源调用（DSH 插件面板）则走 Bearer 头。
  // 诚实说明：校园局域网是明文 HTTP，Cookie 也是明文传的。这是一道门槛，不是加密。
  // 要真正防窃听得上 HTTPS（Tailscale 那条路自带）。
  const ACCESS_TOKEN = (process.env.ACCESS_TOKEN || '').trim();
  const authEnabled = ACCESS_TOKEN.length > 0;
  const COOKIE_NAME = 'banwu_token';

  function parseCookie(header: string | undefined, name: string): string {
    if (!header) return '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return '';
  }

  function safeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a), bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;   // 长度不同直接否，timingSafeEqual 要求等长
    return timingSafeEqual(ba, bb);
  }

  function isAuthed(req: express.Request): boolean {
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (bearer && safeEqual(bearer, ACCESS_TOKEN)) return true;
    const cookie = parseCookie(req.headers.cookie, COOKIE_NAME);
    return !!cookie && safeEqual(cookie, ACCESS_TOKEN);
  }

  // 请求是否走的是 HTTPS。Tailscale serve/funnel 在 127.0.0.1 上终止 TLS 再转给我们，
  // 所以只看 req.secure 会永远是 false，必须认它带过来的 X-Forwarded-Proto。
  function isHttps(req: express.Request): boolean {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https' || req.secure;
  }

  // ===== 登录失败限流 =====
  // 服务上了公网（Tailscale Funnel）之后，/api/login 就是全世界都能敲的门，而门后是
  // 全班学生的隐私数据。口令再长也不该允许无限次尝试。这里按来源计**失败**次数，
  // 超阈值就冷却一段时间；成功即清零，所以正常使用完全无感。
  // 状态放内存（单进程），重启清空 —— 对这道门槛够用。
  const LOGIN_MAX_FAILS = 10;              // 窗口内允许的失败次数
  const LOGIN_WINDOW_MS = 15 * 60 * 1000;  // 统计窗口
  const LOGIN_LOCK_MS = 5 * 60 * 1000;     // 精确桶触发后的冷却时长
  const LOGIN_SHARED_DELAY_MS = 1000;      // 共享桶触发后，每次失败多花的时间
  const loginFails = new Map<string, { count: number; first: number; lockedUntil: number }>();

  // 取限流用的来源标识，并标明这个标识**可不可信**。
  //
  // 判断依据是「连接从哪来」而不是「有没有代理头」：
  //   直连（socket 是真实地址）→ 可信，能区分客户端。
  //   socket 是回环地址 → 请求是经本机反向代理转进来的 → **一律不可信**。
  //
  // ⚠️ 实测教训（2026-09-20，两台不同公网 IP 的机器上验证）：
  // 经 Tailscale Funnel 进来时 socket=127.0.0.1，而且**带上了 X-Forwarded-For 也不代表
  // 真实客户端** —— 学校那台机器（公网 IP 与 Mac 完全不同）一次口令都没输错，却直接吃到
  // 429，说明它和 Mac 落进了同一个桶。第一版实现按「有 XFF 就当作精确来源」来判，
  // 结果就是：一个坏人连错 10 次能把老师锁在门外，持续敲就能一直锁着。
  // 所以这里默认**不信代理头**；确实在前面加了会写真实 IP 的代理（nginx 之类）时，
  // 再用 TRUST_PROXY_HEADERS=1 显式打开。
  const TRUST_PROXY_HEADERS = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY_HEADERS || '');

  function clientKey(req: express.Request): { key: string; precise: boolean } {
    const sock = req.socket?.remoteAddress || '';
    const isLoopback = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
    if (isLoopback) {
      if (TRUST_PROXY_HEADERS) {
        // 代理是「追加」语义时，最后一段才是它亲眼看到的对端地址；
        // 取第一段等于让调用方自报家门，伪造个头就能绕开限流。
        const parts = String(req.headers['x-forwarded-for'] || '')
          .split(',').map(s => s.trim()).filter(Boolean);
        const xff = parts[parts.length - 1];
        if (xff) return { key: xff, precise: true };
      }
      return { key: '__shared__', precise: false };
    }
    return { key: sock || 'unknown', precise: true };
  }

  function loginLockRemainingMs(key: string, precise: boolean): number {
    if (!precise) return 0; // 共享桶永不硬锁 —— 锁了就是连累所有人
    const rec = loginFails.get(key);
    if (!rec) return 0;
    const now = Date.now();
    if (rec.lockedUntil > now) return rec.lockedUntil - now;
    if (now - rec.first > LOGIN_WINDOW_MS) { loginFails.delete(key); return 0; }
    return 0;
  }

  /** 记一次失败；返回该来源窗口内的累计失败次数（调用方据此决定要不要降速） */
  function noteLoginFailure(key: string, precise: boolean): number {
    const now = Date.now();
    const rec = loginFails.get(key);
    let count: number;
    if (!rec || now - rec.first > LOGIN_WINDOW_MS) {
      loginFails.set(key, { count: 1, first: now, lockedUntil: 0 });
      count = 1;
    } else {
      rec.count++;
      count = rec.count;
      if (precise && rec.count >= LOGIN_MAX_FAILS) rec.lockedUntil = now + LOGIN_LOCK_MS;
    }
    // 兜住内存：正常情况下这个 Map 只有个位数条目，异常情况也不能让它无限涨
    if (loginFails.size > 5000) {
      for (const [k, v] of loginFails) {
        if (v.lockedUntil < now && now - v.first > LOGIN_WINDOW_MS) loginFails.delete(k);
      }
      if (loginFails.size > 5000) loginFails.clear();
    }
    return count;
  }

  // ===== 鉴权中间件 =====
  // ⚠️ 必须注册在 express.json **之前**（见下方），否则匿名请求会先被解析完 body 才被拒。
  if (authEnabled) {
    app.use((req, res, next) => {
      // ⚠️ 必须 toLowerCase：Express 的路由匹配**大小写不敏感**，而字符串比较是敏感的。
      // 实测 `GET /API/roster` 能拿到全班名单（含身份证号），`/api/roster` 才返回 401 ——
      // 首字母大写即可绕过全部鉴权。这是真实发生过的漏洞。
      const p = req.path.toLowerCase();
      if (p === '/api/login' || p === '/api/logout') return next();

      if (p.startsWith('/api/')) {
        if (isAuthed(req)) return next();
        res.status(401).json({ error: '未登录' });
        return;
      }
      // 页面导航未登录 → 去登录页。静态资源全部放行：登录页本身要靠它们显示，
      // 而且 css/js/图标里没有任何学生数据（数据全在 /api/*）。
      if (req.method === 'GET' && p !== '/login.html' && (req.headers.accept || '').includes('text/html')) {
        if (!isAuthed(req)) { res.redirect('/login.html'); return; }
      }
      next();
    });
  }

  // base64 照片/签名走 JSON body，默认 100kb 限制会导致 413，放宽到 15mb
  app.use(express.json({ limit: '15mb' }));

  app.post('/api/login', async (req, res) => {
    if (!authEnabled) return res.json({ ok: true, authDisabled: true });

    const { key, precise } = clientKey(req);
    const lockedMs = loginLockRemainingMs(key, precise);
    if (lockedMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(lockedMs / 1000)));
      return res.status(429).json({ error: `口令错误次数过多，请 ${Math.ceil(lockedMs / 60000)} 分钟后再试` });
    }

    const token = String(req.body?.token || '').trim();
    if (!token || !safeEqual(token, ACCESS_TOKEN)) {
      const fails = noteLoginFailure(key, precise);
      // 分不清来源的共享桶（公网那条路）只降速，绝不拒绝：
      // 拒绝就等于「谁都能把老师锁在门外」。降速本身不是防爆破主力
      // （119 bit 的随机口令才是），它的作用是让自动化扫描慢下来。
      if (!precise && fails >= LOGIN_MAX_FAILS) {
        console.error(`[登录] 共享来源连续失败 ${fails} 次（无法区分客户端 IP），已降速。若持续出现请检查是否有人在试口令。`);
        await new Promise((r) => setTimeout(r, LOGIN_SHARED_DELAY_MS));
      }
      return res.status(401).json({ error: '口令不正确' });
    }

    loginFails.delete(key); // 成功即清零，正常使用永远不会被自己的失败次数连累
    // Secure 只在 HTTPS 下加：校园局域网是明文 HTTP，加了 Cookie 就发不出去，
    // 那条直连退路会整个失效。走 Funnel/ts.net 时是真 HTTPS，就加上更稳妥。
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
    res.json({ ok: true });
  });

  app.use(express.static(path.join(__dirname, '..', '页面')));

  const DATA = rootOverride || process.env.DATA_DIR || path.join(__dirname, '..');
  const 原始记录 = path.join(DATA, '原始记录');
  const 学生档案 = path.join(DATA, '学生档案');
  const 班级档案 = path.join(DATA, '班级档案');
  const 配置 = path.join(DATA, '配置');
  const 请假记录 = path.join(DATA, '请假记录');
  const 违纪记录 = path.join(DATA, '违纪记录');
  const 积分记录 = path.join(DATA, '积分记录');
  const 成绩 = path.join(DATA, '成绩');
  const 照片目录 = path.join(配置, '照片');

  async function ensureDir(dir: string) {
    await fs.mkdir(dir, { recursive: true });
  }

  // 数据损坏记录（供 /api/stats 暴露，别让损坏只在日志里）
  const dataCorruptions: { path: string; at: string; quarantine: string }[] = [];

  // 把坏文件改名隔离留证，并记进 dataCorruptions 供接口暴露。
  // 谁先 rename 成功谁负责记录；晚到的会拿到 ENOENT —— 那是「已经被别人隔离走了」，
  // 不是失败，不打日志（实测 10 个并发读同一个坏文件会打 9 条误导性噪音）。
  async function quarantineCorrupt(p: string, e: any) {
    const quarantine = `${p}.corrupt-${Date.now()}`;
    try {
      await fs.rename(p, quarantine);
      dataCorruptions.push({ path: p, at: new Date().toISOString(), quarantine });
      console.error(`[数据损坏] ${p} 解析失败（${e?.message}），已隔离为 ${quarantine}，本次按空数据继续`);
    } catch (e2: any) {
      if (e2?.code !== 'ENOENT') console.error(`[数据损坏] ${p} 解析失败且隔离失败：${e2?.message}`);
    }
  }

  async function readJson<T>(p: string, fallback: T): Promise<T> {
    let raw: string;
    try {
      raw = await fs.readFile(p, 'utf-8');
    } catch (e: any) {
      // 文件不存在是正常情况（首次使用），静默用默认值
      if (e?.code !== 'ENOENT') console.error('[读取失败]', p, e?.message);
      return fallback;
    }
    try {
      return JSON.parse(raw);
    } catch (e: any) {
      // ⚠️ 文件存在但内容坏了（写到一半断电 / 进程被杀 / 磁盘故障）。
      // 绝不能当成空数组返回 —— 那样下一次保存就会把残留数据整段覆盖掉，当天记录永久消失。
      // 做法：先把坏文件改名隔离留证，再退回默认值，并记进 dataCorruptions 供接口暴露。
      await quarantineCorrupt(p, e);
      return fallback;
    }
  }

  // ===== 入参类型兜底 =====
  // 请求体字段的类型不可信：JSON 里完全可以是数字 / 数组 / 对象 / null。
  // 直接对它调 .trim() 会抛 TypeError；而 Express 4 **不接 async 路由的 rejection**，
  // 最终变成 unhandledRejection → Node 默认退出进程 → 任务计划程序每分钟重启 = 崩溃循环。
  // 实测 `POST /api/record {"text":123}` 即可打挂整个服务（未授权也能做到，配合鉴权绕过）。
  function asString(v: unknown): string {
    return typeof v === 'string' ? v : '';
  }

  // ===== 路径参数消毒 =====
  // URL 里的姓名直接参与拼文件路径，必须先消毒。
  // 实测 `GET /api/student/..%2F配置%2Fcanary` 能读到照片/档案目录之外的任意 .json 文件。
  // 学生姓名不可能含路径分隔符，剥掉即可；`.` / `..` 也一并拦掉。
  // 注意要同时处理 `/` 和 `\`：测试跑在 macOS（POSIX），线上跑在 Windows，两者分隔符不同。
  function safePathSegment(raw: unknown): string {
    const s = String(raw ?? '').replace(/[\\/]/g, '').trim();
    return s === '.' || s === '..' ? '' : s;
  }

  // 台账按日期分文件，而 date 直接来自请求（query/body），必须限定成 YYYY-MM-DD。
  // 实测 `POST /api/leaves {"date":"../../audit-cur-pwn"}` 会在数据目录**之外**生成文件，
  // 也能覆写 配置/学生名单.json、待办.json 等任意 .json。
  function safeDate(raw: unknown): string | null {
    const s = String(raw ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    // 光有格式还不够：`2026-13-45` 同样匹配正则，会生成一个谁也读不到的垃圾文件
    // （台账按日期分文件，读的时候永远只用 today()）。构造再回读比对，把 13 月、
    // 2 月 30 日这类不存在的日期挡掉 —— Date 会把它们静默归一成别的日子。
    const d = new Date(`${s}T00:00:00Z`);
    if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
    return s;
  }

  // 临时文件名必须唯一。原先用 `${pid}-${Date.now()}`：同一进程**同一毫秒**内的两次写入
  // 会算出同一个 tmp 路径，后一次 rename 时 tmp 已被前一次搬走 → ENOENT → 500。
  // 实测 3 并发 PUT /api/todos 稳定 1×500，30 并发 29×500（改原子写之前反而全 200）。
  // 加上自增序号 + 随机串后不可能再撞名。
  let tmpSeq = 0;

  // Windows 实测（学校那台机器上跑的对照实验）：目标文件正被别人**读着**时，
  // rename 覆盖会直接失败 —— 持有句柄的一方只声明了 FileShare.Read（.NET 的
  // File.OpenRead / Compress-Archive 就是这么开的），于是：
  //     原子写的 fs.rename 覆盖 → EPERM
  //     旧写法的 fs.writeFile 原地覆盖 → EBUSY
  // 两种写法都失败，所以这不是原子写引入的退化，而是 Windows 一直就有的行为；
  // 触发者是每晚的数据备份、杀毒扫描、搜索索引这类**短时**占用。
  // 这里退避重试几次，把「扫描一下就好」的瞬时占用扛过去；真扛不过去再报错，
  // 前端会明确显示「保存失败，请重试」，比静默失败好。
  // 只有「被占用 / 权限」类错误值得重试；磁盘满、路径不存在等重试也没用。
  const RENAME_RETRY_DELAYS_MS = [0, 50, 150, 350]; // 最多多花 550ms
  const RETRYABLE_RENAME_CODES = ['EPERM', 'EBUSY', 'EACCES'];

  async function writeJson(p: string, data: unknown) {
    // 原子写：先写临时文件，再 rename 覆盖。
    // 直接 writeFile 是「原地截断再写」，中途断电/被杀会留下半截 JSON；
    // 配合上面 readJson 的损坏检测，那半截文件会被隔离 → 当天的记录就真没了。
    // rename 在同一文件系统内是原子操作：读者要么看到旧文件、要么看到新文件，不会看到半截。
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${++tmpSeq}-${randomUUID().slice(0, 8)}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
    } catch (e) {
      try { await fs.unlink(tmp); } catch {}
      throw e;
    }

    let lastErr: any;
    for (const delay of RENAME_RETRY_DELAYS_MS) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      try {
        await fs.rename(tmp, p);
        return;
      } catch (e: any) {
        lastErr = e;
        if (!RETRYABLE_RENAME_CODES.includes(e?.code)) break;
      }
    }
    // 失败路径要把临时文件收干净，否则数据目录里会慢慢堆 `.tmp-*` 垃圾
    try { await fs.unlink(tmp); } catch {}
    throw lastErr;
  }

  // 启动时清扫历史遗留的临时文件：只有「写到一半进程被杀」才会留下 `.tmp-*`。
  // 它们不以 `.json` 结尾，不会被当成数据读，但会在数据目录里越堆越多。
  // 只清 10 分钟前的 —— 绝不碰可能正在进行中的写。
  //
  // ⚠️ 匹配必须严格贴着 writeJson 生成的格式（`<名字>.json.tmp-<pid>-<ts>-<seq>-<8位hex>`）。
  // 早先写成 `f.includes('.tmp-')` 太宽：正常数据文件只要名字里带 `.tmp-`
  // （比如 `keep.tmp-2020.json`）就会被当垃圾删掉 —— 实测确实删了。
  const TEMP_FILE_RE = /\.tmp-\d+-\d+-\d+-[0-9a-f]{8}$/;
  async function sweepTempFiles() {
    const dirs = [原始记录, 学生档案, 配置, 请假记录, 违纪记录, 积分记录, 成绩];
    let removed = 0;
    for (const dir of dirs) {
      let files: string[] = [];
      try { files = await fs.readdir(dir); } catch { continue; }
      for (const f of files) {
        if (!TEMP_FILE_RE.test(f)) continue;
        const full = path.join(dir, f);
        try {
          const st = await fs.stat(full);
          if (!st.isFile()) continue; // 目录不动
          if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue;
          await fs.unlink(full);
          removed++;
        } catch {}
      }
    }
    if (removed) console.log(`[启动清理] 移除 ${removed} 个残留临时文件`);
  }
  // 每次建 app 时顺手扫一遍（异步、不阻塞启动）。10 分钟的年龄门槛保证它
  // 绝不会碰正在进行中的写，所以测试里反复调用也是安全的。
  void sweepTempFiles();

  // ===== 数据写入串行化（防止并发丢数据）=====
  // 记录和学生档案都是「读整个 JSON → 改 → 整体写回」，中间没有任何锁。
  // 实测：同时提交 10 条记录，接口全部返回成功，实际只存下 3 条 —— 静默丢 7 条。
  // 真实触发场景：手机离线队列补传时会连续快速 POST；或两台设备同时记录。
  //
  // 这里用一条全局 promise 链把「读-改-写」排队。用全局而不是按文件加锁，
  // 是因为 findRecord 要跨所有日期文件查找，按文件锁护不住它。
  // 写入量很小（日均几条），串行化的开销可以忽略。
  //
  // ⚠️ 使用约束：锁内只放文件读写（毫秒级）。**绝不能把 AI 调用放进来** ——
  // 那会让「记一笔」等上十几秒。
  //
  // 锁是**可重入**的（AsyncLocalStorage 记住「当前异步上下文已经持锁」）：
  // 已经在锁内的代码再调 withDataLock 会直接执行，不会等自己。这样每个读写点都可以
  // 放心地各自套一把锁，不用去背「谁调了谁、会不会嵌套」—— 原先必须靠人工核对
  // 调用链，漏一个就是并发丢数据。
  const lockCtx = new AsyncLocalStorage<boolean>();
  let dataLockTail: Promise<unknown> = Promise.resolve();
  function withDataLock<T>(fn: () => Promise<T>): Promise<T> {
    if (lockCtx.getStore()) return fn(); // 可重入：已在锁内，直接跑
    const run = dataLockTail.then(
      () => lockCtx.run(true, fn),
      () => lockCtx.run(true, fn), // 前一个失败也要继续执行下一个
    );
    dataLockTail = run.then(() => {}, () => {});
    return run;
  }

  // 「读-改-写」专用读。与 readJson 的关键区别：**读失败绝不退化成 fallback**。
  //
  // 为什么必须分开：readJson 对「除 ENOENT 之外的任何读失败」（EACCES/EBUSY/EPERM/EIO）
  // 都静默返回 fallback，这对只读接口是对的（少显示点数据总比 500 好），但对
  // 「读出来 → 改 → 整体写回」是灾难：把 fallback 写回等于**读不出来就清空数据**。
  // 实测：`chmod 000 配置/学生名单.json` 之后一次 PUT → 名单 2 人变 0 人，而且
  // 没有隔离文件可救（文件本身没坏，只是读不到）。Windows 上杀软/同步盘占用会给出
  // 同类错误码。所以这里宁可抛错让前端显示「保存失败，请重试」，也不能静默清空。
  //
  // 文件不存在 = 正常（首次写入），仍旧用 fallback —— 否则新数据永远写不进去。
  async function readJsonForUpdate<T>(p: string, fallback: T): Promise<T> {
    let raw: string;
    try {
      raw = await fs.readFile(p, 'utf-8');
    } catch (e: any) {
      if (e?.code === 'ENOENT') return fallback; // 还没有这个文件，正常
      const err: any = new Error(`数据文件读不出来，已中止本次写入以免覆盖：${p}（${e?.code || e?.message}）`);
      err.status = 503;
      throw err;
    }
    try {
      return JSON.parse(raw);
    } catch (e: any) {
      // 内容坏了：先让 readJson 那套隔离逻辑把它留证（改名为 .corrupt-*），
      // 然后**中止写入**。绝不能拿空数据把坏文件覆盖掉。
      await quarantineCorrupt(p, e);
      const err: any = new Error(`数据文件已损坏，已隔离留证并中止本次写入：${p}`);
      err.status = 500;
      throw err;
    }
  }

  // 读-改-写助手：把「读 JSON → 改 → 原子写回」整体放进可重入的全局锁。
  // 所有会改数据文件的端点都该走它，别再手写 read+write。
  // 注意 mutator 里只能做纯内存计算 —— 它是在锁内跑的。
  async function mutateJson<T>(p: string, fallback: T, mutator: (cur: T) => T | Promise<T>): Promise<T> {
    return withDataLock(async () => {
      const cur = await readJsonForUpdate<T>(p, fallback);
      const next = await mutator(cur);
      await writeJson(p, next);
      return next;
    });
  }

  async function readText(p: string): Promise<string> {
    try { return await fs.readFile(p, 'utf-8'); } catch { return ''; }
  }

  // ===== Record helpers =====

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
    /** 客户端生成的幂等键：离线队列重发时不产生第二条记录 */
    clientId?: string;
    /** 分析失败原因。有值 = 试过但失败了，与「还没分析」区分开 */
    analyzeError?: string;
    /**
     * 这条留痕生成的那条待办的 id（AI 自动待办）。幂等靠它：
     * 重新分析时待办还在 → 只更新文本，绝不新建第二条；
     * 待办已被老师删掉 → **不再重建**（尊重老师的选择）。
     */
    todoId?: string;
  }

  function getRecordFile(date: string) {
    return path.join(原始记录, `${date}.json`);
  }

  async function getDayRecords(date: string): Promise<JournalRecord[]> {
    return readJson<JournalRecord[]>(getRecordFile(date), []);
  }

  async function saveDayRecords(date: string, records: JournalRecord[]) {
    await ensureDir(原始记录);
    await writeJson(getRecordFile(date), records);
  }

  // 按 clientId 查重（幂等）。只在这个字段存在时才扫描 —— 离线补传重发时才有，
  // 正常在线保存不带这个字段，不付出扫描成本。
  async function findByClientId(clientId: string): Promise<JournalRecord | null> {
    if (!clientId) return null;
    await ensureDir(原始记录);
    const files = await fs.readdir(原始记录);
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
      const hit = records.find(r => r.clientId === clientId);
      if (hit) return hit;
    }
    return null;
  }

  // 按 id 找记录。可选 dateHint：已知这条记录属于哪一天时先看那个文件，避免为了
  // 回写一条记录把**全部**日期文件读一遍。AI 分析回写时调用方手上就有 record.time，
  // 一年数据量下这一下能从「读 365 个文件」降到「读 1 个文件」。
  // hint 只是加速，不命中就退回全量扫描，所以不会因为日期算错而找不到记录。
  async function findRecord(
    id: string,
    dateHint?: string,
  ): Promise<{ date: string; index: number; record: JournalRecord } | null> {
    if (dateHint && /^\d{4}-\d{2}-\d{2}$/.test(dateHint)) {
      const records = await getDayRecords(dateHint);
      const index = records.findIndex(r => r.id === id);
      if (index !== -1) return { date: dateHint, index, record: records[index] };
    }
    await ensureDir(原始记录);
    const files = await fs.readdir(原始记录);
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const date = f.replace('.json', '');
      if (date === dateHint) continue; // 上面已经查过
      const records = await getDayRecords(date);
      const index = records.findIndex(r => r.id === id);
      if (index !== -1) return { date, index, record: records[index] };
    }
    return null;
  }

  // 通用：在指定台账目录（按日期分文件）里按 id 查找记录，返回 {date, index, record}
  async function findInDir(dir: string, id: string): Promise<{ date: string; index: number; record: any } | null> {
    await ensureDir(dir);
    const files = await fs.readdir(dir);
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const date = f.replace('.json', '');
      const records = await readJson<any[]>(path.join(dir, f), []);
      const index = records.findIndex((r: any) => r.id === id);
      if (index !== -1) return { date, index, record: records[index] };
    }
    return null;
  }

  function now() { return new Date().toISOString(); }

  // 台账单条「编辑 / 删除」的统一入口。
  // ⚠️ 关键点：**定位也必须发生在锁内**。findInDir 返回的 index 只是「它读的那一刻」
  // 的下标；如果在锁外先定位、再拿这个下标进锁写回，中间只要有别的请求删掉了前面一条，
  // 下标就指向了别人的记录 —— 实测并发编辑+删除能写出重复记录（数组里两条同 id）。
  // 所以：锁内重新按 id 定位，再按下标写回。
  // 返回值：{ok:false} = 记录不存在；{ok:true, record:null} = 已删除；否则是更新后的记录。
  async function mutateLedgerEntry<T extends { id: string }>(
    dir: string,
    id: string,
    mutator: (record: T) => T | null,
  ): Promise<{ ok: false } | { ok: true; record: T | null }> {
    return withDataLock(async () => {
      const found = await findInDir(dir, id);
      if (!found) return { ok: false as const };
      const file = path.join(dir, `${found.date}.json`);
      const records = await readJson<T[]>(file, []);
      const idx = records.findIndex(r => r.id === id);
      if (idx === -1) return { ok: false as const };

      const next = mutator(records[idx]);
      if (next === null) records.splice(idx, 1);
      else records[idx] = next;
      await writeJson(file, records);
      return { ok: true as const, record: next };
    });
  }

  // 本地日期（YYYY-MM-DD）：记录按本地天归档，避免 UTC 日期把早晨（0点-8点）的记录算到前一天
  function localDate(d: Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function today() { return localDate(new Date()); }

  // ===== POST /api/record =====
  app.post('/api/record', async (req, res) => {
    // 类型兜底：text 必须是字符串、photos 必须是数组，否则下面的 .trim()/.length 会抛错打挂进程
    const text = asString(req.body?.text);
    const base64Photos = Array.isArray(req.body?.photos) ? req.body.photos : [];
    if (!text.trim() && !base64Photos.length) return res.status(400).json({ error: '内容不能为空' });

    const ts = asString(req.body?.time) || now();
    // 非法 time（如 "not-a-date"）会让文件名变成 NaN-NaN-NaN.json —— 记录落进谁也看不到的
    // 垃圾文件，而且此后不断往里堆。日期算不出来就退回当前时间。
    const parsedTs = new Date(ts);
    const date = localDate(isNaN(parsedTs.getTime()) ? new Date() : parsedTs);

    // Save photos to files
    const photoPaths: string[] = [];
    const writtenPhotos: string[] = []; // 磁盘绝对路径，重发命中幂等时用来回收
    if (base64Photos?.length) {
      await ensureDir(照片目录);
      for (const base64 of base64Photos) {
        if (typeof base64 !== 'string') continue; // 元素类型不可信：数字/对象会让 .match 抛错
        const matches = base64.match(/^data:image\/(\w+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const filename = `photo_${Date.now()}_${randomUUID().slice(0,6)}.${ext}`;
          const full = path.join(照片目录, filename);
          await fs.writeFile(full, Buffer.from(matches[2], 'base64'));
          writtenPhotos.push(full);
          photoPaths.push(`/api/photo/${filename}`);
        }
      }
    }

    // 幂等键。⚠️ 查重必须放在下面的写锁**之内**：放在锁外的话，
    // 三个并发重发会全部先查、全部查不到，然后各写一条 —— 等于没去重（实测复现过）。
    const clientId = asString(req.body?.clientId);

    const record: JournalRecord = {
      id: `r_${Date.now()}_${randomUUID().slice(0, 6)}`,
      ...(clientId ? { clientId } : {}),
      text: (text || '').trim(),
      time: ts,
      tags: [],
      students: [],
      category: '其他',
      hidden: false,
      edited: false,
      analyzed: false,
      photos: photoPaths,
      createdAt: ts,
      updatedAt: ts,
    };

    // 锁内先查重再写入，保证「查重 → 写盘」是原子的
    const outcome = await withDataLock(async () => {
      if (clientId) {
        const dup = await findByClientId(clientId);
        if (dup) return { duplicate: true as const, id: dup.id, time: dup.time };
      }
      const records = await getDayRecords(date);
      records.push(record);
      await saveDayRecords(date, records);
      return { duplicate: false as const, id: record.id, time: record.time };
    });

    if (outcome.duplicate) {
      // 客户端重发同一条：返回已存在的那条，不再写第二条。
      // 照片是**在查重之前**落盘的（要先把 base64 变成磁盘路径才能建记录），
      // 所以重发会留下永远不会被引用的孤儿照片文件 —— 这里是唯一的补收时机。
      // 离线队列补传失败重试时最典型：同步 3 次就在磁盘上留 3 份。
      await Promise.all(writtenPhotos.map(f => fs.unlink(f).catch(() => {})));
      return res.json({ ok: true, id: outcome.id, date: localDate(new Date(outcome.time)), duplicate: true });
    }

    // 有文字或有图片都要分析。原先只判断 record.text，导致「只发图不写字」的记录
    // 从来不会启动分析，却照样存了下来 —— 用户以为记好了，其实没归档。
    if (record.text || record.photos.length) {
      analyzeRecord(record).catch(() => {});
    }

    res.json({ ok: true, id: record.id, date });
  });

  // ===== PUT /api/record/:id =====
  app.put('/api/record/:id', async (req, res) => {
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: '内容不能为空' });

    // 锁内只做读改写；档案重建和 AI 调用都放到锁外（它们各自会取锁 / 很慢）
    const outcome = await withDataLock(async () => {
      const found = await findRecord(req.params.id);
      if (!found) return null;

      const oldStudents = found.record.students || [];
      found.record.text = text.trim();
      found.record.edited = true;
      found.record.updatedAt = now();
      // 重新 AI 分析
      found.record.tags = [];
      found.record.students = [];
      found.record.category = '其他';
      found.record.analyzed = false;
      // 上次分析失败的标记也要清掉。留着的话前端最长 45 秒都会顶着「分析失败」，
      // 用户刚改完内容却看到上一轮的失败提示，会以为改动没生效。
      delete found.record.analyzeError;

      const records = await getDayRecords(found.date);
      records[found.index] = found.record;
      await saveDayRecords(found.date, records);
      return { oldStudents, record: found.record };
    });
    if (!outcome) return res.status(404).json({ error: '记录不存在' });

    // 旧归属学生（若分析后不再归属）也要重建，避免档案计数残留
    await rebuildStudentProfiles(outcome.oldStudents);
    analyzeRecord(outcome.record).catch(() => {});

    res.json({ ok: true });
  });

  // ===== DELETE /api/record/:id =====
  app.delete('/api/record/:id', async (req, res) => {
    const affected = await withDataLock(async () => {
      const found = await findRecord(req.params.id);
      if (!found) return null;

      const names = found.record.students || [];
      found.record.hidden = true;
      found.record.updatedAt = now();

      const records = await getDayRecords(found.date);
      records[found.index] = found.record;
      await saveDayRecords(found.date, records);
      return names;
    });
    if (!affected) return res.status(404).json({ error: '记录不存在' });

    // 隐藏后相关学生档案计数应同步回收
    await rebuildStudentProfiles(affected);

    res.json({ ok: true });
  });

  // POST /api/record/:id/restore — 恢复被隐藏（软删除）的记录
  app.post('/api/record/:id/restore', async (req, res) => {
    const affected = await withDataLock(async () => {
      const found = await findRecord(req.params.id);
      if (!found) return null;

      found.record.hidden = false;
      found.record.updatedAt = now();

      const records = await getDayRecords(found.date);
      records[found.index] = found.record;
      await saveDayRecords(found.date, records);
      return found.record.students || [];
    });
    if (!affected) return res.status(404).json({ error: '记录不存在' });

    // 恢复后相关学生档案计数补回
    await rebuildStudentProfiles(affected);

    res.json({ ok: true });
  });

  // ===== GET /api/records =====
  // 不传任何参数时行为与原来完全一致（全量数组）。
  // 可选参数：offset/limit 分页（坏参数忽略，不报错）、category 按分类过滤、q 关键词搜索（与 /api/search 同规则）
  app.get('/api/records', async (req, res) => {
    await ensureDir(原始记录);
    // ?hidden=1 时返回已隐藏的记录（用于"隐藏记录/回收站"恢复）；缺省返回未隐藏，行为不变
    const showHidden = req.query.hidden === '1' || req.query.hidden === 'true';
    const files = await fs.readdir(原始记录);
    const allRecords: JournalRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
      allRecords.push(...records.filter(r => (showHidden ? r.hidden : !r.hidden)).map(r => ({
        ...r, photos: r.photos || [], tags: r.tags || [], students: r.students || [],
      })));
    }
    allRecords.sort((a, b) => b.time.localeCompare(a.time));

    const q = (req.query.q as string || '').trim().toLowerCase();
    const category = (req.query.category as string || '').trim();
    const hasPageParams = req.query.offset !== undefined || req.query.limit !== undefined;
    if (!q && !category && !hasPageParams) return res.json(allRecords);

    let filtered = allRecords;
    if (category && category !== '全部') {
      filtered = filtered.filter(r => r.category === category);
    }
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      filtered = filtered.filter(r => {
        const text = r.text.toLowerCase();
        const students = r.students.map(s => s.toLowerCase());
        return terms.every(t => text.includes(t) || students.some(s => s.includes(t)));
      });
    }
    if (hasPageParams) {
      const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
      const rawLimit = parseInt(req.query.limit as string, 10);
      // limit 缺失或非法 → 不截断（返回 offset 之后的全部）
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : filtered.length;
      filtered = filtered.slice(offset, offset + limit);
    }
    res.json(filtered);
  });

  // ===== GET /api/search?q=xxx =====
  app.get('/api/search', async (req, res) => {
    const q = (req.query.q as string || '').trim().toLowerCase();
    if (!q) return res.json([]);
    // 空格分词，多个关键词取交集（AND），如"潘思宇 受伤"
    const terms = q.split(/\s+/).filter(Boolean);

    await ensureDir(原始记录);
    const files = await fs.readdir(原始记录);
    const results: JournalRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
      for (const r of records) {
        if (r.hidden) continue;
        const text = r.text.toLowerCase();
        const students = (r.students || []).map(s => s.toLowerCase());
        if (terms.every(t => text.includes(t) || students.some(s => s.includes(t)))) {
          results.push({ ...r, photos: r.photos || [], tags: r.tags || [], students: r.students || [] });
        }
      }
    }
    results.sort((a, b) => b.time.localeCompare(a.time));
    res.json(results);
  });

  // ===== Students =====

  interface StudentComment {
    text: string;
    createdAt: string;
  }

  interface StudentProfile {
    name: string;
    class: string;
    tags: { [tag: string]: number };
    summary: string;
    recordCount: number;
    lastMentioned: string;
    comments?: StudentComment[];
  }

  interface TodoItem {
    id: string;
    text: string;
    completed: boolean;
    createdAt: string;
    completedAt?: string;
    /** 'ai' = 由留痕的 AI 分析自动生成；手动加的没有这个字段 */
    source?: 'ai';
    /** AI 待办的来源记录 id，便于回溯「这条待办是哪条留痕带出来的」 */
    fromRecord?: string;
    /** AI 给出的「为什么要跟进」，作为小字显示，方便老师判断它是不是想多了 */
    reason?: string;
  }

  // 待办文件的唯一读入口。历史上 `PUT /api/todos` 不校验类型，一个 `{"evil":1}`
  // 就能让 `/api/today` 的 `todos.filter` 抛错、首页永久 500（不修数据就好不了）。
  // 写入端已经堵住了，这里再兜一层：读到非数组就当空列表，同时打日志留痕 ——
  // 「页面能打开」比「把坏数据显示出来」重要。
  async function readTodos(): Promise<TodoItem[]> {
    const data = await readJson<unknown>(path.join(配置, '待办.json'), []);
    if (Array.isArray(data)) return data as TodoItem[];
    console.error('[待办] 文件内容不是数组，已按空列表处理（请检查 配置/待办.json）');
    return [];
  }

  // 要改待办文件时必须用这个：readJson 读失败会退化成 fallback，而调用方紧接着要把
  // 结果整体写回 —— 那就是「读不出来 = 清空全部待办」（和 D1 那条同一个坑）。
  async function readTodosForUpdate(): Promise<TodoItem[]> {
    const data = await readJsonForUpdate<unknown>(path.join(配置, '待办.json'), []);
    if (Array.isArray(data)) return data as TodoItem[];
    // 文件里是历史遗留的畸形内容（对象/字符串）：当空数组处理，
    // 随后写回会把这份垃圾换成正常数组 —— 与 readTodos 的展示口径一致。
    console.error('[待办] 文件内容不是数组，将在本次写入时修正');
    return [];
  }

  // ===== 偏好设置（目前只有「记录后自动生成待办」一项）=====
  const 偏好设置文件 = path.join(配置, '偏好设置.json');

  async function readPreferences(): Promise<{ autoTodo: boolean }> {
    const data = await readJson<any>(偏好设置文件, {});
    // 默认开启；只有显式写了 false 才关
    return { autoTodo: data?.autoTodo?.enabled !== false };
  }

  // 积分规则的唯一读入口。同一个坑：文件里若是 null / 数组 / 数字，
  // `rules.enabled`、`rules.presets` 会抛错，`/api/today` 和 `/api/rules` 一起 500。
  async function readRules(): Promise<any> {
    const defaults = { deductionThreshold: 10, enabled: true };
    const data = await readJson<unknown>(path.join(配置, '积分规则.json'), defaults);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as any;
    console.error('[积分规则] 文件内容不是对象，已按默认规则处理（请检查 配置/积分规则.json）');
    return defaults;
  }

  async function getStudentProfile(name: string): Promise<StudentProfile> {
    const safe = safePathSegment(name); // 防路径穿越：见 safePathSegment 注释
    const file = path.join(学生档案, `${safe}.json`);
    return readJson<StudentProfile>(file, {
      name, class: '', tags: {}, summary: '', recordCount: 0, lastMentioned: ''
    });
  }

  // 要写回档案时必须用这个：档案里存着家访字段（过敏史/强弱科/待跟进）、手机约定、
  // 学期评语，读失败时用空档案写回等于把这些全抹掉（实测 EACCES 下就会发生）。
  async function getStudentProfileForUpdate(name: string): Promise<StudentProfile> {
    const safe = safePathSegment(name);
    return readJsonForUpdate<StudentProfile>(path.join(学生档案, `${safe}.json`), {
      name, class: '', tags: {}, summary: '', recordCount: 0, lastMentioned: ''
    });
  }

  async function saveStudentProfile(profile: StudentProfile) {
    await ensureDir(学生档案);
    const safe = safePathSegment(profile.name); // 同上：profile.name 可能来自请求体
    await writeJson(path.join(学生档案, `${safe}.json`), profile);
  }

  // 档案的「读-改-写」统一入口：整体在锁内，避免两个请求（如两条记录的 AI 分析同时
  // 重建同一个学生档案、或生成评语撞上档案重建）各自读到旧值再各写一份，后写的赢。
  async function mutateStudentProfile(
    name: string,
    mutator: (p: StudentProfile) => void | Promise<void>,
  ): Promise<StudentProfile> {
    return withDataLock(async () => {
      const profile = await getStudentProfileForUpdate(name);
      await mutator(profile);
      await saveStudentProfile(profile);
      return profile;
    });
  }

  // 从全部记录重算学生档案的 recordCount/lastMentioned/tags（幂等，避免增量累计导致重复计数）。
  //
  // 一次扫描算完**所有**要重建的学生。原先是对每个学生各扫一遍全部记录文件：
  // 编辑一条「提到全班」的记录（50 人）就是 51 次全量扫描串行做完 —— 实测在
  // 一年数据量（365 天 / 3650 条）下要 983ms，期间整个写入锁都被占着。
  // 改成一次扫描 + 每人一次小档案读写，乘数没了。
  async function rebuildStudentProfiles(names: string[]) {
    const wanted = [...new Set(names.filter(Boolean))];
    if (!wanted.length) return;

    // 先在锁内一次扫描统计出所有人的数字，再写档案 —— 全都得在锁内，
    // 否则「扫描到的记录快照」和「写回的档案」之间会有别的写入插进来。
    await withDataLock(async () => {
      const stats = new Map<string, { recordCount: number; lastMentioned: string; tags: { [tag: string]: number } }>();
      for (const name of wanted) stats.set(name, { recordCount: 0, lastMentioned: '', tags: {} });

      await ensureDir(原始记录);
      const files = await fs.readdir(原始记录);
      for (const f of files.filter(f => f.endsWith('.json'))) {
        const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
        for (const r of records) {
          if (r.hidden) continue;
          for (const name of r.students || []) {
            const s = stats.get(name);
            if (!s) continue; // 只统计这次要重建的人
            s.recordCount++;
            if (!s.lastMentioned || r.time > s.lastMentioned) s.lastMentioned = r.time;
            if (r.category && r.category !== '其他') s.tags[r.category] = (s.tags[r.category] || 0) + 1;
          }
        }
      }

      for (const name of wanted) {
        const s = stats.get(name)!;
        const profile = await getStudentProfileForUpdate(name);
        profile.recordCount = s.recordCount;
        profile.lastMentioned = s.lastMentioned;
        profile.tags = s.tags;
        await saveStudentProfile(profile);
      }
    });
  }

  // 单个学生的重建（保留原入口，语义不变）
  async function rebuildStudentProfile(name: string) {
    await rebuildStudentProfiles([name]);
  }

  // GET /api/students
  app.get('/api/students', async (_req, res) => {
    await ensureDir(学生档案);
    // 只列名单上的学生；有档案但不在名单里的历史数据不展示
    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
    const list = [];
    for (const s of roster) {
      const profile = await readJson<StudentProfile>(path.join(学生档案, `${s.name}.json`), {
        name: s.name, class: '', tags: {}, summary: '', recordCount: 0, lastMentioned: ''
      });
      // 只挑列表真正用到的字段。原先 `...profile` 把整个档案摊开，
      // 一次请求把 50 人的健康状况（过敏）、强弱科、家访待跟进、评语全部打包返回，
      // 而列表页只用到 name/studentId/gender/tags/recordCount。
      list.push({
        name: profile.name,
        class: profile.class,
        tags: profile.tags,
        recordCount: profile.recordCount,
        lastMentioned: profile.lastMentioned,
        // 只给条数，不给评语正文：列表页只用它判断「这个学生有没有评语」，
        // 批量生成评语要靠它跳过已有评语的学生。当初收窄字段时漏了这个，
        // 导致「全班都已有评语」永远不触发、预计人数永远等于全班。
        commentCount: Array.isArray(profile.comments) ? profile.comments.length : 0,
        studentId: s.studentId || '',
        gender: s.gender || '',
        birthday: s.birthday || '',
      });
    }
    // 有记录的学生靠前，无记录的靠后
    list.sort((a, b) => (b.recordCount || 0) - (a.recordCount || 0));
    res.json(list);
  });

  // 学生详情取数：GET /api/student/:name 与 POST /api/comment 共用
  async function getStudentDetail(name: string) {
    const profile = await getStudentProfile(name);

    // 获取该学生的记录
    await ensureDir(原始记录);
    const files = await fs.readdir(原始记录);
    const records: JournalRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const dayRecords = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
      for (const r of dayRecords) {
        if (!r.hidden && r.students.includes(name)) records.push({ ...r, photos: r.photos || [], tags: r.tags || [], students: r.students || [] });
      }
    }
    records.sort((a, b) => b.time.localeCompare(a.time));

    // 统计请假/违纪/积分（同时收集明细数组，供详情页展示/编辑/删除）
    let leaveCount = 0, disciplineCount = 0, pointsTotal = 0, pointsAdd = 0, pointsDeduct = 0;
    const leaves: any[] = [], disciplines: any[] = [], points: any[] = [];
    try {
      await ensureDir(请假记录); await ensureDir(违纪记录); await ensureDir(积分记录);
      const lfFiles = await fs.readdir(请假记录);
      for (const f of lfFiles.filter(f => f.endsWith('.json'))) {
        const list = await readJson<any[]>(path.join(请假记录, f), []);
        for (const l of list) if (l.studentName === name) { leaves.push(l); leaveCount++; }
      }
      const dcFiles = await fs.readdir(违纪记录);
      for (const f of dcFiles.filter(f => f.endsWith('.json'))) {
        const list = await readJson<any[]>(path.join(违纪记录, f), []);
        for (const d of list) if (d.studentName === name) { disciplines.push(d); disciplineCount++; }
      }
      const ptFiles = await fs.readdir(积分记录);
      for (const f of ptFiles.filter(f => f.endsWith('.json'))) {
        const pts = await readJson<any[]>(path.join(积分记录, f), []);
        for (const p of pts) {
          if (p.studentName !== name) continue;
          points.push(p);
          if (p.type === 'add') { pointsTotal += p.points; pointsAdd++; }
          else { pointsTotal -= p.points; pointsDeduct++; }
        }
      }
    } catch {}
    const byCreated = (a: any, b: any) => (b.createdAt || '').localeCompare(a.createdAt || '');
    leaves.sort(byCreated);
    disciplines.sort(byCreated);
    points.sort(byCreated);

    // 从名单获取扩展信息
    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
    const rosterEntry = roster.find(s => s.name === name);

    // 历次考试成绩（含班级名次），按日期倒序
    const exams: any[] = [];
    try {
      await ensureDir(成绩);
      const totalOf = (entry: any, subjects: string[]) => round1((subjects || []).reduce((sum, sub) => {
        const v = entry?.[sub];
        return sum + (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      }, 0));
      for (const f of (await fs.readdir(成绩)).filter(f => f.endsWith('.json'))) {
        const e = await readJson<any>(path.join(成绩, f), null);
        if (!e || !e.id) continue;
        const myScores = (e.scores || {})[name];
        if (!myScores) continue;
        const subjects = e.subjects || [];
        const totals = Object.keys(e.scores || {}).map(n => ({ n, t: totalOf(e.scores[n], subjects) }));
        totals.sort((a, b) => b.t - a.t);
        const idx = totals.findIndex(x => x.n === name);
        exams.push({
          id: e.id, name: e.name, date: e.date,
          subjects, scores: myScores,
          total: totalOf(myScores, subjects),
          // 并列同名次（竞赛式排名）：同分的人共享前面第一个同分者的名次。
          // 学校发的成绩表就是这么算的（82 分两人都是第 7，下一名从 9 开始），
          // 原先的 idx+1 会给出 7 和 8，老师一对照就以为系统算错了。
          rank: idx >= 0 ? totals.findIndex(x => x.t === totals[idx].t) + 1 : null,
          classSize: totals.length,
        });
      }
      exams.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    } catch {}

    return {
      profile: {
        ...profile,
        studentId: rosterEntry?.studentId || '',
        gender: rosterEntry?.gender || '',
        birthday: rosterEntry?.birthday || '',
        origin: rosterEntry?.origin || '',
        address: rosterEntry?.address || '',
        contactPhone: rosterEntry?.contactPhone || '',
        parent1Role: rosterEntry?.parent1Role || '',
        parent1Phone: rosterEntry?.parent1Phone || '',
        parent2Role: rosterEntry?.parent2Role || '',
        parent2Phone: rosterEntry?.parent2Phone || '',
      },
      records,
      stats: { leaveCount, disciplineCount, pointsTotal, pointsAdd, pointsDeduct },
      leaves,
      disciplines,
      points,
      exams,
    };
  }

  // GET /api/student/:name
  app.get('/api/student/:name', async (req, res) => {
    res.json(await getStudentDetail(req.params.name));
  });

  // POST /api/student
  app.post('/api/student', async (req, res) => {
    const { name, class: cls } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: '姓名不能为空' });
    const profile: StudentProfile = {
      name: name.trim(), class: cls || '', tags: {}, summary: '', recordCount: 0, lastMentioned: ''
    };
    await withDataLock(async () => { await saveStudentProfile(profile); });
    res.json({ ok: true });
  });

  // PUT /api/student/:name
  app.put('/api/student/:name', async (req, res) => {
    await mutateStudentProfile(req.params.name, (profile) => {
      if (req.body.name) profile.name = req.body.name;
      if (req.body.class !== undefined) profile.class = req.body.class;
      if (req.body.summary !== undefined) profile.summary = req.body.summary;
    });
    res.json({ ok: true });
  });

  // ===== 学期评语（存进学生档案 comments 数组） =====

  // POST /api/comment {name, tone?} — AI 生成评语并追加进档案（tone: formal/encourage/warn，非法按 formal）
  app.post('/api/comment', async (req, res) => {
    const { name, tone } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: '姓名不能为空' });

    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
    if (!roster.some(s => s.name === name)) return res.status(404).json({ error: '学生不在名单中' });

    if (!aiConfigured()) return res.status(503).json({ error: 'AI 未配置，请先设置 DEEPSEEK_API_KEY' });

    const detail = await getStudentDetail(name);
    const text = await generateComment({
      name,
      summary: detail.profile.summary || '',
      tags: detail.profile.tags || {},
      records: detail.records.map(r => ({ time: r.time, category: r.category, text: r.text })),
      stats: detail.stats,
    }, tone);
    if (!text) return res.status(502).json({ error: 'AI 生成失败，请稍后重试' });

    // AI 生成（慢，必须在锁外）已完成，这里只做「追加进数组 → 写回」，整体在锁内，
    // 否则两个学生同时在生成评语时会互相覆盖对方的 comments。
    const { comments } = await mutateStudentProfile(name, (p) => {
      p.comments = [...(Array.isArray(p.comments) ? p.comments : []), { text, createdAt: now() }];
    });

    res.json({ text, comments });
  });

  // PUT /api/comment {name, comments} — 整体回写 comments 数组（照 /api/todos 整体写模式）
  app.put('/api/comment', async (req, res) => {
    const { name, comments } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: '姓名不能为空' });
    if (!Array.isArray(comments)) return res.status(400).json({ error: 'comments 必须是数组' });

    const clean: StudentComment[] = comments
      .filter((c: any) => c && typeof c.text === 'string' && c.text.trim())
      .map((c: any) => ({ text: c.text, createdAt: c.createdAt || now() }));

    await mutateStudentProfile(name, (profile) => { profile.comments = clean; });
    res.json({ ok: true });
  });

  // ===== Roster =====

  // GET /api/roster
  app.get('/api/roster', async (_req, res) => {
    const file = path.join(配置, '学生名单.json');
    const roster = await readJson<any[]>(file, []);
    // 身份证号不返回给前端：界面从来不显示它，而免密之后这个接口是全网可读的
    // （数据本身仍留在 学生名单.json 里，需要时看文件或原始 Excel）。
    res.json((Array.isArray(roster) ? roster : []).map(s => {
      if (!s || typeof s !== 'object') return s;
      const { idCard, ...rest } = s as any;
      return rest;
    }));
  });

  // POST /api/roster/import
  // 整表覆盖写入名单时的兜底：**客户端没给的字段保留旧值**（缺键、null、空串都算「没给」）。
  //
  // 为什么必须有这层（两个都是真实会踩的坑）：
  //   ① `/api/roster` 出于隐私不再返回 idCard，而前端「添加学生」是
  //      「GET 整表 → push 一个 → POST /api/roster/import 整表写回」——
  //      没有兜底的话，加一个学生就会把全班 50 个身份证号一次抹掉。
  //   ② Excel 上传名单只解析 姓名/性别/座位，原先整表覆盖会把学号、生日、初中、
  //      联系方式、家访档案全部清空。
  // 想真正清空某个字段，用 PUT /api/roster/:name（那边是 Object.assign，给空串就清空）。
  function mergeRosterEntries(incoming: any[], existing: any[]): any[] {
    const byName = new Map(
      (Array.isArray(existing) ? existing : [])
        .filter(s => s && typeof s.name === 'string' && s.name)
        .map(s => [s.name, s]));
    return incoming.map(s => {
      const prev = byName.get(s?.name);
      if (!prev) return s;
      const out: any = { ...s };
      for (const [k, v] of Object.entries(prev)) {
        const cur = out[k];
        if (cur === undefined || cur === null || cur === '') out[k] = v;
      }
      return out;
    });
  }

  app.post('/api/roster/import', async (req, res) => {
    const { students } = req.body;
    if (!Array.isArray(students)) return res.status(400).json({ error: '需要学生数组' });
    await ensureDir(配置);
    const file = path.join(配置, '学生名单.json');
    const out = await withDataLock(async () => {
      const old = await readJsonForUpdate<any[]>(file, []);
      const merged = mergeRosterEntries(students, old);
      await writeJson(file, merged);
      return merged;
    });
    res.json({ ok: true, count: out.length });
  });

  // PUT /api/roster/:name
  app.put('/api/roster/:name', async (req, res) => {
    const file = path.join(配置, '学生名单.json');
    let found = false;
    await mutateJson<any[]>(file, [], (roster) => {
      const idx = roster.findIndex(s => s.name === req.params.name);
      if (idx === -1) return roster;
      found = true;
      Object.assign(roster[idx], req.body);
      return roster;
    });
    if (!found) return res.status(404).json({ error: '学生不存在' });
    res.json({ ok: true });
  });

  // DELETE /api/roster/:name
  app.delete('/api/roster/:name', async (req, res) => {
    const file = path.join(配置, '学生名单.json');
    // 名单改动和档案文件的删除要一起在锁内完成：否则「名单里已没有这个人」
    // 和「档案文件还在」的中间态会被并发的 /api/students 读到。
    const removed = await withDataLock(async () => {
      const roster = await readJson<any[]>(file, []);
      const filtered = roster.filter(s => s.name !== req.params.name);
      if (filtered.length === roster.length) return false;
      await writeJson(file, filtered);
      // 同步清理该学生的档案文件（名单外档案不再展示，避免孤儿数据）
      await fs.rm(path.join(学生档案, `${safePathSegment(req.params.name)}.json`), { force: true });
      return true;
    });
    if (!removed) return res.status(404).json({ error: '学生不存在' });
    res.json({ ok: true });
  });

  // POST /api/roster/upload — Excel 文件上传导入
  // 限 5MB：multer 用的是内存存储，不限大小的话一个超大文件就能把内存吃光。
  // 配合若未设 ACCESS_TOKEN 的部署，匿名请求即可造成 OOM。
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
  app.post('/api/roster/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: '请上传文件' });

    try {
      const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<any>(sheet);

      // 自动识别列名：支持"姓名""名字""name"等
      const nameKeys = ['姓名', '名字', 'name', '学生姓名', '学生'];
      const genderKeys = ['性别', 'gender', '男/女'];
      const seatKeys = ['座位', '座号', 'seat', '位置', '座位号'];

      function findField(row: any, keys: string[]): string {
        for (const k of keys) {
          if (row[k] !== undefined && row[k] !== null) return String(row[k]).trim();
        }
        return '';
      }

      const students = rows
        .map(row => ({
          name: findField(row, nameKeys),
          gender: findField(row, genderKeys),
          seat: findField(row, seatKeys),
        }))
        .filter(s => s.name);

      if (!students.length) {
        return res.status(400).json({ error: '未找到有效学生数据，请确保表格有"姓名"列' });
      }

      await ensureDir(配置);
      const file = path.join(配置, '学生名单.json');
      const merged = await withDataLock(async () => {
        // 同 /api/roster/import：Excel 里没有的字段保留旧值，
        // 否则传一份只有姓名的表格就会把学号/生日/联系方式/家访档案全清空
        const old = await readJsonForUpdate<any[]>(file, []);
        const out = mergeRosterEntries(students, old);
        await writeJson(file, out);
        return out;
      });
      res.json({ ok: true, count: merged.length, students: merged });
    } catch (e: any) {
      res.status(400).json({ error: `解析失败: ${e.message}` });
    }
  });

  // POST /api/roster/batch — 批量添加学生（纯文本，每行一个名字）
  app.post('/api/roster/batch', async (req, res) => {
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: '内容不能为空' });

    const names = text.split(/[\n,，、\s]+/).map((s: string) => s.trim()).filter(Boolean);
    if (!names.length) return res.status(400).json({ error: '未找到有效姓名' });

    const file = path.join(配置, '学生名单.json');
    await ensureDir(配置);
    let added = 0;
    // 读-合并-写整体在锁内：并发的两个批量导入若各自读旧名单再写回，后写的会把先写的整批吞掉
    const merged = await mutateJson<any[]>(file, [], (existing) => {
      const existingNames = new Set(existing.map(s => s.name));
      const newStudents = names.filter((n: string) => !existingNames.has(n)).map((n: string) => ({ name: n, gender: '', seat: '' }));
      added = newStudents.length;
      return [...existing, ...newStudents];
    });

    res.json({ ok: true, added, total: merged.length });
  });

  // ===== Exams 成绩 =====

  interface Exam {
    id: string;
    name: string;
    date: string; // YYYY-MM-DD
    subjects: string[];
    scores: { [student: string]: { [subject: string]: number } };
    createdAt: string;
  }

  function safeExamId(raw: string) { return String(raw).replace(/[^\w-]/g, ''); }

  async function listExams(): Promise<Exam[]> {
    await ensureDir(成绩);
    const files = await fs.readdir(成绩);
    const exams: Exam[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const e = await readJson<Exam | null>(path.join(成绩, f), null);
      if (e && e.id) exams.push(e);
    }
    // 按日期倒序，同日期按创建时间倒序
    return exams.sort((a, b) =>
      (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  // POST /api/exams/upload — Excel 成绩导入（照 /api/roster/upload 模式）
  // 第一列姓名（支持"姓名/名字/name"），其余列为科目；名单外的行跳过并在响应列出
  app.post('/api/exams/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: '请上传文件' });
    const examName = String(req.body?.name ?? req.query.name ?? '').trim();
    const examDate = String(req.body?.date ?? req.query.date ?? '').trim();
    if (!examName) return res.status(400).json({ error: '请提供考试名称（name 字段）' });
    if (examDate && !/^\d{4}-\d{2}-\d{2}$/.test(examDate)) {
      return res.status(400).json({ error: '日期格式应为 YYYY-MM-DD' });
    }

    try {
      const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<any>(sheet);
      if (!rows.length) return res.status(400).json({ error: '表格为空，未找到任何数据行' });

      const nameKeys = ['姓名', '名字', 'name'];
      const header = Object.keys(rows[0]).map(h => String(h).trim());
      const nameCol = header.find(h => nameKeys.includes(h));
      if (!nameCol) return res.status(400).json({ error: '未找到"姓名"列，请确保表格第一列是姓名' });
      const subjects = header.filter(h => h !== nameCol && h);
      if (!subjects.length) return res.status(400).json({ error: '未找到任何科目列' });

      const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
      const rosterNames = new Set(roster.map(s => s.name));

      const scores: Exam['scores'] = {};
      const skipped: string[] = [];
      for (const row of rows) {
        const student = String(row[nameCol] ?? '').trim();
        if (!student) continue;
        if (!rosterNames.has(student)) { skipped.push(student); continue; }
        const entry: { [subject: string]: number } = {};
        for (const sub of subjects) {
          const v = row[sub];
          if (v === undefined || v === null || v === '') continue; // 缺考/空单元格
          const num = Number(v);
          if (!Number.isFinite(num)) continue;
          entry[sub] = num;
        }
        scores[student] = entry;
      }

      if (!Object.keys(scores).length) {
        return res.status(400).json({ error: '没有有效成绩数据（姓名都不在名单中或分数为空）', skipped });
      }

      const exam: Exam = {
        id: `exam_${Date.now()}_${randomUUID().slice(0, 6)}`,
        name: examName,
        date: examDate || today(),
        subjects,
        scores,
        createdAt: now(),
      };
      await ensureDir(成绩);
      await writeJson(path.join(成绩, `${exam.id}.json`), exam);
      res.json({
        ok: true,
        exam: {
          id: exam.id, name: exam.name, date: exam.date,
          subjects: exam.subjects, studentCount: Object.keys(scores).length,
        },
        skipped,
      });
    } catch (e: any) {
      res.status(400).json({ error: `解析失败: ${e.message}` });
    }
  });

  // GET /api/exams — 考试列表（按日期倒序）
  app.get('/api/exams', async (_req, res) => {
    const exams = await listExams();
    res.json(exams.map(e => ({
      id: e.id,
      name: e.name,
      date: e.date,
      subjectCount: (e.subjects || []).length,
      studentCount: Object.keys(e.scores || {}).length,
    })));
  });

  // DELETE /api/exam/:id — 删除导错的考试
  app.delete('/api/exam/:id', async (req, res) => {
    const id = safeExamId(req.params.id);
    const file = path.join(成绩, `${id}.json`);
    const exam = await readJson<Exam | null>(file, null);
    if (!exam) return res.status(404).json({ error: '考试不存在' });
    await fs.rm(file, { force: true });
    res.json({ ok: true });
  });

  // 分数段（百分制五段，边界 60 归 60-69）：[<60, 60-69, 70-79, 80-89, 90-100]
  function bandIndex(score: number): number {
    if (score < 60) return 0;
    if (score < 70) return 1;
    if (score < 80) return 2;
    if (score < 90) return 3;
    return 4;
  }
  function round1(n: number) { return Math.round(n * 10) / 10; }

  // GET /api/exam/:id — 考试原始数据 + 分析（均分/分数段/进退步/短板）
  app.get('/api/exam/:id', async (req, res) => {
    const id = safeExamId(req.params.id);
    const exam = await readJson<Exam | null>(path.join(成绩, `${id}.json`), null);
    if (!exam) return res.status(404).json({ error: '考试不存在' });

    const subjects = exam.subjects || [];
    const scores = exam.scores || {};

    // 科目均分+分数段：只算该科有分的人（缺考不进分母）
    const subjectAnalysis: { [sub: string]: { mean: number | null; bands: number[] } } = {};
    for (const sub of subjects) {
      const vals = Object.values(scores)
        .map(s => s[sub])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const bands = [0, 0, 0, 0, 0];
      for (const v of vals) bands[bandIndex(v)]++;
      subjectAnalysis[sub] = {
        mean: vals.length ? round1(vals.reduce((a, b) => a + b, 0) / vals.length) : null,
        bands,
      };
    }

    // 前一次考试：日期严格早于本次、最近的一次
    const all = await listExams();
    const prev = all
      .filter(e => e.id !== exam.id && (e.date || '') < (exam.date || ''))
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0] || null;

    // 学生维度：总分/名次/进退步/短板
    const studentNames = Object.keys(scores);
    const totals: { [name: string]: number } = {};
    for (const name of studentNames) {
      const entry = scores[name] || {};
      totals[name] = round1(subjects.reduce((sum, sub) => {
        const v = entry[sub];
        return sum + (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      }, 0));
    }
    const ranked = [...studentNames].sort((a, b) => totals[b] - totals[a]);

    // 两次考试科目集合完全一致时，总分才有可比性。
    // ⚠️ 实测踩过：中考 7 科（600+ 分）与只有数学一科的周测（92 分）比总分 = -515.5，
    // 前端会把这个数字直接显示出来，看着像全班暴跌。
    const sameSubjectSet = (a: string[], b: string[]) =>
      a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
    const totalsComparable = !!prev && sameSubjectSet(subjects, prev.subjects || []);

    // 并列同名次（竞赛式排名）：同分共享名次，下一名跳号（82、82 → 第 7、第 7，再下一个第 9）。
    // 学校发的成绩表就是这样，原先的 i+1 会给出 7 和 8。
    let lastTotal: number | null = null;
    let lastRank = 0;

    const students = ranked.map((name, i) => {
      const entry = scores[name] || {};
      const myScores = subjects
        .map(sub => entry[sub])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

      if (lastTotal === null || totals[name] !== lastTotal) lastRank = i + 1;
      lastTotal = totals[name];

      // 进退步：对比前一次考试；两考都没有的科目跳过
      let vsPrev: { total: number | null; totalComparable: boolean; subjects: { [sub: string]: number }; prevAbsent: boolean } | null = null;
      if (prev) {
        const prevEntry = (prev.scores || {})[name] || {};
        const hasPrevScores = Object.values(prevEntry).some(v => typeof v === 'number' && Number.isFinite(v));
        const diffs: { [sub: string]: number } = {};
        for (const sub of new Set([...subjects, ...(prev.subjects || [])])) {
          const cur = entry[sub];
          const before = prevEntry[sub];
          if (typeof cur === 'number' && Number.isFinite(cur) &&
              typeof before === 'number' && Number.isFinite(before)) {
            diffs[sub] = round1(cur - before);
          }
        }
        let totalDiff: number | null = null;
        if (hasPrevScores && myScores.length && totalsComparable) {
          const prevTotal = (prev.subjects || []).reduce((sum, sub) => {
            const v = prevEntry[sub];
            return sum + (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          }, 0);
          totalDiff = round1(totals[name] - prevTotal);
        }
        vsPrev = { total: totalDiff, totalComparable: totalsComparable, subjects: diffs, prevAbsent: !hasPrevScores };
      }

      // 短板：低于班级均分最多、且低于自身各科均分的科目（两个条件都要）
      let weak: string | null = null;
      if (myScores.length) {
        const ownMean = myScores.reduce((a, b) => a + b, 0) / myScores.length;
        let maxGap = 0;
        for (const sub of subjects) {
          const v = entry[sub];
          if (typeof v !== 'number' || !Number.isFinite(v)) continue;
          const cls = subjectAnalysis[sub]?.mean;
          if (cls === null || cls === undefined) continue;
          const gap = cls - v;
          if (v < ownMean && gap > maxGap) { maxGap = gap; weak = sub; }
        }
      }

      return { name, total: totals[name], rank: lastRank, vsPrev, weak };
    });

    res.json({
      ...exam,
      analysis: {
        subjects: subjectAnalysis,
        students,
        prevExam: prev ? { id: prev.id, name: prev.name, date: prev.date } : null,
        // 告诉前端「总分能不能比」：科目不一致时前端要显示「科目不同」而不是一个假数字
        totalsComparable,
      },
    });
  });

  // GET /api/stats — 统计概览
  app.get('/api/stats', async (_req, res) => {
    await ensureDir(原始记录);
    await ensureDir(学生档案);

    const recordFiles = await fs.readdir(原始记录);
    let totalRecords = 0;
    let totalHidden = 0;
    for (const f of recordFiles.filter(f => f.endsWith('.json'))) {
      const records = await readJson<JournalRecord[]>(path.join(原始记录, f), []);
      totalRecords += records.filter(r => !r.hidden).length;
      totalHidden += records.filter(r => r.hidden).length;
    }

    const studentFiles = await fs.readdir(学生档案);
    const studentCount = studentFiles.filter(f => f.endsWith('.json')).length;

    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);

    res.json({
      totalRecords,
      corruptFiles: dataCorruptions.length, // 有损坏文件被隔离时 > 0，值得排查
      hiddenRecords: totalHidden,
      studentProfiles: studentCount,
      rosterCount: roster.length,
    });
  });

  // ===== 节假日（今日页倒计时用）=====
  //
  // 内置一份核对过的日期表；同时支持 `配置/节假日.json` 覆盖/追加 ——
  // 寒暑假、校历这类日期因校而异，写死在代码里不合适，放文件里老师/我都能改。
  // 文件格式：[{"name":"寒假","date":"2027-01-23"}, ...]
  //
  // 日期来源（2026-09-21 核对）：
  //   2026 年中秋/国庆 = 国务院办公厅《关于 2026 年部分节假日安排的通知》（gov.cn）
  //   2027 年农历节日 = 香港天文台《2027 年公历与农历日期对照表》，
  //   该表用 2026 年做了反向校验：推算出的春节 2/17、端午 6/19、中秋 9/25
  //   与官方通知逐条吻合，所以同一方法推 2027 可信。
  //   ⚠️ 2027 年的官方放假安排通常要到 2026 年 11 月才公布，届时核对一次即可。
  const DEFAULT_HOLIDAYS: { name: string; date: string }[] = [
    { name: '中秋节', date: '2026-09-25' },
    { name: '国庆节', date: '2026-10-01' },
    { name: '元旦', date: '2027-01-01' },
    { name: '春节', date: '2027-02-06' },
    { name: '清明节', date: '2027-04-05' },
    { name: '劳动节', date: '2027-05-01' },
    { name: '端午节', date: '2027-06-09' },
    { name: '中秋节', date: '2027-09-15' },
    { name: '国庆节', date: '2027-10-01' },
  ];

  app.get('/api/holidays', async (_req, res) => {
    const custom = await readJson<any[]>(path.join(配置, '节假日.json'), []);
    const extra = (Array.isArray(custom) ? custom : [])
      .filter(h => h && typeof h.name === 'string' && h.name.trim() && safeDate(h.date))
      .map(h => ({ name: h.name.trim(), date: safeDate(h.date)! }));
    // 同一天以文件里的为准（老师自己填的优先于内置）
    const byDate = new Map<string, string>();
    for (const h of DEFAULT_HOLIDAYS) byDate.set(h.date, h.name);
    for (const h of extra) byDate.set(h.date, h.name);
    const holidays = [...byDate.entries()]
      .map(([date, name]) => ({ name, date }))
      .sort((a, b) => a.date.localeCompare(b.date));
    res.json({ holidays });
  });

  // ===== Class Info =====

  app.get('/api/class-info', async (_req, res) => {
    res.json(await readJson(path.join(配置, '班级信息.json'), {
      name: '', grade: ''
    }));
  });

  app.post('/api/class-info', async (req, res) => {
    await ensureDir(配置);
    const file = path.join(配置, '班级信息.json');
    // 合并写入，避免前端只提交部分字段时丢掉 gaokaoDate 等已有字段。
    // 读-合并-写必须在锁内：两个并发的局部保存各自读旧值再写回，后写的会抹掉先写的字段。
    await mutateJson<any>(file, {}, (existing) => ({ ...existing, ...req.body }));
    res.json({ ok: true });
  });

  // ===== Timetable 课程表 =====
  // 两种形态共存，向后兼容：
  //   periods —— 手填的「今日课程」，老数据与老前端都用它
  //   week    —— 周课表 { "1": [...], ..., "5": [...] }，键是 getDay()（1=周一）
  // 有 week 时前端按今天星期几自动取对应那行；PUT 不带 week 就保留原有的 week，
  // 免得旧前端（只发 periods）一次保存就把整张周课表抹掉。
  const 课程表文件 = path.join(配置, '课程表.json');

  app.get('/api/timetable', async (_req, res) => {
    const data = await readJson<any>(课程表文件, { periods: [] });
    res.json({ periods: Array.isArray(data?.periods) ? data.periods : [], week: data?.week || {} });
  });

  app.put('/api/timetable', async (req, res) => {
    const periods = Array.isArray(req.body?.periods) ? req.body.periods : [];
    await ensureDir(配置);
    // 不带 week 时要沿用已有的 week —— 读旧值 + 写回必须整体在锁内，
    // 否则并发的两次保存会把对方的 week 覆盖成空对象（整张周课表消失）。
    const saved = await mutateJson<any>(课程表文件, {}, (existing) => ({
      periods,
      week: req.body?.week !== undefined ? req.body.week : (existing?.week || {}),
    }));
    res.json({ ok: true, periods: saved.periods, week: saved.week });
  });

  // ===== Today =====

  app.get('/api/today', async (_req, res) => {
    const classInfo = await readJson<{ name: string; grade: string }>(
      path.join(配置, '班级信息.json'), { name: '', grade: '' }
    );
    // ⚠️ 用 let：下面的预警自动建待办会拿锁内重读的结果替换它，保证响应里带上新建的待办
    let todos = await readTodos();
    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);

    // 今日记录数
    const todayRecords = await getDayRecords(today());

    // 生日检测
    const todayStr = today();
    const birthdays = roster.filter(s => {
      if (!s.birthday) return false;
      const b = s.birthday; // 格式: MM-DD
      const t = todayStr.slice(5); // MM-DD
      return b === t;
    }).map(s => s.name);

    // 今日请假/违纪/积分数量
    let todayLeaves = 0, todayDisciplines = 0, todayPoints = 0;
    try {
      const leaves = await readJson<any[]>(path.join(请假记录, `${todayStr}.json`), []);
      todayLeaves = leaves.length;
    } catch {}
    try {
      const disciplines = await readJson<any[]>(path.join(违纪记录, `${todayStr}.json`), []);
      todayDisciplines = disciplines.length;
    } catch {}
    try {
      const points = await readJson<any[]>(path.join(积分记录, `${todayStr}.json`), []);
      todayPoints = points.filter((p: any) => p.type === 'add').reduce((s: number, p: any) => s + p.points, 0)
                   - points.filter((p: any) => p.type === 'deduct').reduce((s: number, p: any) => s + p.points, 0);
    } catch {}

    // 预警检测
    const rules = await readRules();
    let warnings: Array<{ studentName: string; totalPoints: number }> = [];
    if (rules.enabled) {
      await ensureDir(积分记录);
      const ptFiles = await fs.readdir(积分记录);
      const sp: { [name: string]: number } = {};
      for (const f of ptFiles.filter(f => f.endsWith('.json'))) {
        const pts = await readJson<any[]>(path.join(积分记录, f), []);
        for (const p of pts) {
          sp[p.studentName] = (sp[p.studentName] || 0) + (p.type === 'deduct' ? -p.points : p.points);
        }
      }
      warnings = Object.entries(sp)
        .filter(([, total]) => total <= -rules.deductionThreshold)
        .map(([studentName, totalPoints]) => ({ studentName, totalPoints }));

      // 预警自动生成待办（同一学生只生成一条未完成待办）
      // ⚠️ 上面的 todos 是锁外读的，绝不能直接改它再写回 —— 那会把这段时间里用户
      // 刚新增/勾选的待办整段覆盖掉（真实事故：一次保存清空了 231 条家访待办）。
      // 先拿锁外读到的副本做个廉价预判，只有真要新增时才进锁重新读一遍再判一次。
      const needAdd = warnings.some(w => !todos.some(t => !t.completed && t.text.includes(`约谈 ${w.studentName}`)));
      if (needAdd) {
        todos = await withDataLock(async () => {
          const fresh = await readTodos();
          let changed = false;
          for (const w of warnings) {
            if (fresh.some(t => !t.completed && t.text.includes(`约谈 ${w.studentName}`))) continue;
            fresh.push({
              id: `td_${Date.now()}_${randomUUID().slice(0, 6)}`,
              text: `约谈 ${w.studentName}（累计扣分 ${Math.abs(w.totalPoints)}，已达预警阈值）`,
              completed: false,
              createdAt: now(),
            });
            changed = true;
          }
          if (changed) {
            await ensureDir(配置);
            await writeJson(path.join(配置, '待办.json'), fresh);
          }
          return fresh;
        });
      }
    }

    res.json({
      date: todayStr,
      weekday: ['周日','周一','周二','周三','周四','周五','周六'][new Date().getDay()],
      classInfo,
      birthdays,
      todos: todos.filter(t => !t.completed),
      warnings,
      stats: {
        todayRecords: todayRecords.filter(r => !r.hidden).length,
        rosterCount: roster.length,
        todayLeaves,
        todayDisciplines,
        todayPoints,
      }
    });
  });

  // ===== GET /api/photo/:filename =====
  app.get('/api/photo/:filename', async (req, res) => {
    // 必须 basename 消毒：实测 `/api/photo/..%2F..%2F配置%2F机密.txt` 能读到照片目录之外的文件，
    // 最严重可以读到 .env（里面是 DeepSeek Key 和访问口令）。
    // 下面 /api/profile-photo 一直是这么写的，这个端点当初漏了。
    const safe = path.basename(String(req.params.filename || ''));
    const filePath = path.join(照片目录, safe);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(safe).toLowerCase();
      const mimeTypes: { [ext: string]: string } = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
      res.contentType(mimeTypes[ext] || 'image/jpeg');
      res.send(data);
    } catch { res.status(404).json({ error: '照片不存在' }); }
  });

  // 家访照片（存于 学生档案/照片/）
  app.get('/api/profile-photo/:filename', async (req, res) => {
    const safe = path.basename(req.params.filename);
    const filePath = path.join(学生档案, '照片', safe);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(safe).toLowerCase();
      const mimeTypes: { [ext: string]: string } = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
      res.contentType(mimeTypes[ext] || 'image/jpeg');
      res.send(data);
    } catch { res.status(404).json({ error: '照片不存在' }); }
  });

  // ===== Leave Records =====

  interface LeaveRecord {
    id: string;
    studentName: string;
    date: string;
    reason: string;
    pickupPerson: string;
    createdAt: string;
    updatedAt: string;
  }

  app.get('/api/leaves', async (req, res) => {
    const date = safeDate(req.query.date) || today();
    res.json(await readJson<LeaveRecord[]>(path.join(请假记录, `${date}.json`), []));
  });

  app.get('/api/leaves/all', async (_req, res) => {
    await ensureDir(请假记录);
    const files = await fs.readdir(请假记录);
    const all: LeaveRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      all.push(...await readJson<LeaveRecord[]>(path.join(请假记录, f), []));
    }
    all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(all);
  });

  app.post('/api/leaves', async (req, res) => {
    const { studentName, reason, pickupPerson, date } = req.body;
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });
    const ts = safeDate(date) || today();
    const record: LeaveRecord = {
      id: `lv_${Date.now()}_${randomUUID().slice(0, 6)}`,
      studentName: studentName.trim(),
      date: ts,
      reason: reason || '',
      pickupPerson: pickupPerson || '',
      createdAt: now(),
      updatedAt: now(),
    };
    await ensureDir(请假记录);
    await mutateJson<LeaveRecord[]>(path.join(请假记录, `${ts}.json`), [], (records) => {
      records.push(record);
      return records;
    });
    res.json({ ok: true, id: record.id });
  });

  // PUT /api/leaves/:id — 编辑请假记录
  app.put('/api/leaves/:id', async (req, res) => {
    // 先判存在再校验字段：保持「记录不存在就 404」的原有语义
    // （否则同一个请求会从 404 变成 400，前端按状态码分支的逻辑会走偏）
    if (!await findInDir(请假记录, req.params.id)) {
      return res.status(404).json({ error: '请假记录不存在' });
    }
    const { studentName, reason, pickupPerson } = req.body;
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });
    const outcome = await mutateLedgerEntry<LeaveRecord>(请假记录, req.params.id, (rec) => ({
      ...rec,
      studentName: studentName.trim(),
      reason: reason || '',
      pickupPerson: pickupPerson || '',
      updatedAt: now(),
    }));
    if (!outcome.ok) return res.status(404).json({ error: '请假记录不存在' });
    res.json({ ok: true });
  });

  // DELETE /api/leaves/:id — 删除请假记录
  app.delete('/api/leaves/:id', async (req, res) => {
    const outcome = await mutateLedgerEntry<LeaveRecord>(请假记录, req.params.id, () => null);
    if (!outcome.ok) return res.status(404).json({ error: '请假记录不存在' });
    res.json({ ok: true });
  });

  // ===== Discipline Records =====

  interface DisciplineRecord {
    id: string;
    studentName: string;
    date: string;
    issue: string;
    result: string;
    signature?: string;
    photos: string[];
    createdAt: string;
    updatedAt: string;
  }

  app.get('/api/disciplines', async (req, res) => {
    const date = safeDate(req.query.date) || today();
    res.json(await readJson<DisciplineRecord[]>(path.join(违纪记录, `${date}.json`), []));
  });

  app.get('/api/disciplines/all', async (_req, res) => {
    await ensureDir(违纪记录);
    const files = await fs.readdir(违纪记录);
    const all: DisciplineRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      all.push(...await readJson<DisciplineRecord[]>(path.join(违纪记录, f), []));
    }
    all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(all);
  });

  app.post('/api/disciplines', async (req, res) => {
    const { studentName, issue, result, signature, date, photos: base64Photos } = req.body;
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });
    const ts = safeDate(date) || today();

    const photoPaths: string[] = [];
    if (base64Photos?.length) {
      await ensureDir(照片目录);
      for (const base64 of base64Photos) {
        // 与 PUT 保持同一套语义：已经是 /api/photo/... 的路径直接沿用，
        // 只有新上传的 base64 才落盘。原先这里只认 base64，导致「编辑后另存」
        // 或前端回传已有路径时照片被静默丢掉。
        if (typeof base64 === 'string' && base64.startsWith('/api/photo/')) { photoPaths.push(base64); continue; }
        if (typeof base64 !== 'string') continue; // 元素类型不可信：数字/对象会让 .match 抛错
        const matches = base64.match(/^data:image\/(\w+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const filename = `disc_${Date.now()}_${randomUUID().slice(0,6)}.${ext}`;
          await fs.writeFile(path.join(照片目录, filename), Buffer.from(matches[2], 'base64'));
          photoPaths.push(`/api/photo/${filename}`);
        }
      }
    }

    const record: DisciplineRecord = {
      id: `dc_${Date.now()}_${randomUUID().slice(0, 6)}`,
      studentName: studentName.trim(),
      date: ts,
      issue: issue || '',
      result: result || '',
      signature: signature || '',
      photos: photoPaths,
      createdAt: now(),
      updatedAt: now(),
    };
    await ensureDir(违纪记录);
    await mutateJson<DisciplineRecord[]>(path.join(违纪记录, `${ts}.json`), [], (records) => {
      records.push(record);
      return records;
    });
    res.json({ ok: true, id: record.id });
  });

  // PUT /api/disciplines/:id — 编辑违纪记录（文本字段 + 可选签名/照片；照片数组可混存已有路径与新 base64）
  app.put('/api/disciplines/:id', async (req, res) => {
    const { studentName, issue, result, signature, photos } = req.body;

    // 先确认记录存在，再落照片。照片是纯 I/O、必须在锁外做，但如果放到存在性检查之前，
    // 一个「id 打错」的请求就会在磁盘上留下没人引用的孤儿照片（照片没有任何回收机制）。
    // 这里的结果只是快速失败；真正的一致性仍由下面锁内的重新定位保证。
    if (!await findInDir(违纪记录, req.params.id)) {
      return res.status(404).json({ error: '违纪记录不存在' });
    }
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });

    let newPhotoPaths: string[] | null = null;
    const writtenPhotoFiles: string[] = []; // 若下面发现记录已被别人删掉，用来回收
    if (Array.isArray(photos)) {
      const photoPaths: string[] = [];
      await ensureDir(照片目录);
      for (const item of photos) {
        if (typeof item === 'string' && item.startsWith('/api/photo/')) { photoPaths.push(item); continue; }
        const matches = String(item || '').match(/^data:image\/(\w+);base64,(.+)$/);
        if (matches) {
          const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
          const filename = `disc_${Date.now()}_${randomUUID().slice(0, 6)}.${ext}`;
          const full = path.join(照片目录, filename);
          await fs.writeFile(full, Buffer.from(matches[2], 'base64'));
          writtenPhotoFiles.push(full);
          photoPaths.push(`/api/photo/${filename}`);
        }
      }
      newPhotoPaths = photoPaths;
    }

    const outcome = await mutateLedgerEntry<DisciplineRecord>(违纪记录, req.params.id, (rec) => ({
      ...rec,
      studentName: studentName.trim(),
      issue: issue || '',
      result: result || '',
      updatedAt: now(),
      ...(signature !== undefined ? { signature: signature || '' } : {}),
      ...(newPhotoPaths ? { photos: newPhotoPaths } : {}),
    }));
    if (!outcome.ok) {
      // 预检查之后被别的请求删掉了：把刚写的照片收回来，别留孤儿
      await Promise.all(writtenPhotoFiles.map(f => fs.unlink(f).catch(() => {})));
      return res.status(404).json({ error: '违纪记录不存在' });
    }
    res.json({ ok: true });
  });

  // DELETE /api/disciplines/:id — 删除违纪记录
  app.delete('/api/disciplines/:id', async (req, res) => {
    const outcome = await mutateLedgerEntry<DisciplineRecord>(违纪记录, req.params.id, () => null);
    if (!outcome.ok) return res.status(404).json({ error: '违纪记录不存在' });
    res.json({ ok: true });
  });

  // ===== Points Records =====

  interface PointsRecord {
    id: string;
    studentName: string;
    date: string;
    type: 'add' | 'deduct';
    points: number;
    reason: string;
    createdAt: string;
  }

  app.get('/api/points', async (req, res) => {
    const date = safeDate(req.query.date) || today();
    res.json(await readJson<PointsRecord[]>(path.join(积分记录, `${date}.json`), []));
  });

  app.get('/api/points/all', async (_req, res) => {
    await ensureDir(积分记录);
    const files = await fs.readdir(积分记录);
    const all: PointsRecord[] = [];
    for (const f of files.filter(f => f.endsWith('.json'))) {
      all.push(...await readJson<PointsRecord[]>(path.join(积分记录, f), []));
    }
    all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(all);
  });

  app.get('/api/points/summary', async (req, res) => {
    const student = req.query.student as string;
    await ensureDir(积分记录);
    const files = await fs.readdir(积分记录);
    const summary: { [name: string]: { total: number; addCount: number; deductCount: number } } = {};
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const records = await readJson<PointsRecord[]>(path.join(积分记录, f), []);
      for (const r of records) {
        if (student && r.studentName !== student) continue;
        if (!summary[r.studentName]) summary[r.studentName] = { total: 0, addCount: 0, deductCount: 0 };
        if (r.type === 'add') { summary[r.studentName].total += r.points; summary[r.studentName].addCount++; }
        else { summary[r.studentName].total -= r.points; summary[r.studentName].deductCount++; }
      }
    }
    if (student) return res.json({ studentName: student, ...(summary[student] || { total: 0, addCount: 0, deductCount: 0 }) });
    res.json(summary);
  });

  app.post('/api/points', async (req, res) => {
    const { studentName, type, points, reason, date } = req.body;
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });
    if (!type || !['add', 'deduct'].includes(type)) return res.status(400).json({ error: 'type 必须是 add 或 deduct' });
    const ts = safeDate(date) || today();
    const record: PointsRecord = {
      id: `pt_${Date.now()}_${randomUUID().slice(0, 6)}`,
      studentName: studentName.trim(),
      date: ts,
      type,
      points: points || 1,
      reason: reason || '',
      createdAt: now(),
    };
    await ensureDir(积分记录);
    await mutateJson<PointsRecord[]>(path.join(积分记录, `${ts}.json`), [], (records) => {
      records.push(record);
      return records;
    });
    res.json({ ok: true, id: record.id });
  });

  // PUT /api/points/:id — 编辑积分记录
  app.put('/api/points/:id', async (req, res) => {
    // 同 /api/leaves/:id：先判存在，保住「不存在 → 404」的原有语义
    if (!await findInDir(积分记录, req.params.id)) {
      return res.status(404).json({ error: '积分记录不存在' });
    }
    const { studentName, type, points, reason } = req.body;
    if (!studentName?.trim()) return res.status(400).json({ error: '学生姓名不能为空' });
    if (type && !['add', 'deduct'].includes(type)) return res.status(400).json({ error: 'type 必须是 add 或 deduct' });
    const pts = Number(points);
    const outcome = await mutateLedgerEntry<PointsRecord>(积分记录, req.params.id, (rec) => ({
      ...rec,
      studentName: studentName.trim(),
      ...(type ? { type } : {}),
      ...(Number.isFinite(pts) ? { points: pts } : {}),
      reason: reason || '',
    }));
    if (!outcome.ok) return res.status(404).json({ error: '积分记录不存在' });
    res.json({ ok: true });
  });

  // DELETE /api/points/:id — 删除积分记录
  app.delete('/api/points/:id', async (req, res) => {
    const outcome = await mutateLedgerEntry<PointsRecord>(积分记录, req.params.id, () => null);
    if (!outcome.ok) return res.status(404).json({ error: '积分记录不存在' });
    res.json({ ok: true });
  });

  // ===== Todos =====

  app.get('/api/todos', async (_req, res) => {
    res.json(await readTodos());
  });

  app.put('/api/todos', async (req, res) => {
    await ensureDir(配置);
    // 必须校验是数组：之前谁 POST 一个对象进来（`{"evil":1}`）就会写进文件，
    // 之后 `/api/today` 的 `todos.filter(...)` 会永久 500 —— 整个「今日」首页打不开，
    // 而且不修数据就永远好不了。写入端堵住 + 读取端兜底（见 readTodos）。
    if (!Array.isArray(req.body)) return res.status(400).json({ error: '待办必须是数组' });
    // 整体覆盖式写入是既定接口语义（前端先 GET 再 PUT）。套锁是为了和
    // 「/api/today 预警自动建待办」串起来 —— 否则两个写入交错时必有一方丢数据。
    await withDataLock(async () => { await writeJson(path.join(配置, '待办.json'), req.body); });
    res.json({ ok: true });
  });

  // ===== Rules =====

  // 积分常用项目默认值：规则文件无 presets 字段时 GET 返回这组，保持与旧前端写死的 12 项一致
  const DEFAULT_POINT_PRESETS = {
    deduct: [
      { label: '迟到', points: 2 }, { label: '未交作业', points: 1 }, { label: '课堂违纪', points: 3 },
      { label: '卫生不合格', points: 1 }, { label: '未穿校服', points: 1 }, { label: '带手机', points: 5 }
    ],
    add: [
      { label: '作业优秀', points: 2 }, { label: '课堂积极', points: 1 }, { label: '助人为乐', points: 3 },
      { label: '卫生标兵', points: 2 }, { label: '进步明显', points: 3 }, { label: '班级贡献', points: 5 }
    ]
  };

  app.get('/api/rules', async (_req, res) => {
    const rules = await readRules();
    if (!rules.presets) rules.presets = DEFAULT_POINT_PRESETS;
    res.json(rules);
  });

  app.put('/api/rules', async (req, res) => {
    await ensureDir(配置);
    // 同 /api/todos：非对象一律拒绝。文件被写成 null/数组后 /api/rules 与 /api/today 都会 500
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: '规则必须是对象' });
    }
    await withDataLock(async () => { await writeJson(path.join(配置, '积分规则.json'), req.body); });
    res.json({ ok: true });
  });

  // ===== 偏好设置 =====
  // 目前只有一项：记录保存并分析后，是否让 AI 自动生成待办。默认开启。
  app.get('/api/preferences', async (_req, res) => {
    const prefs = await readPreferences();
    res.json({ autoTodo: { enabled: prefs.autoTodo } });
  });

  app.put('/api/preferences', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: '设置必须是对象' });
    }
    // 只接受认识的部分，合并写入（照 /api/class-info 的做法，避免把别的设置抹掉）
    await ensureDir(配置);
    await mutateJson<any>(偏好设置文件, {}, (cur) => {
      const next = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? cur : {};
      if (body.autoTodo !== undefined) {
        const enabled = body?.autoTodo?.enabled;
        if (typeof enabled !== 'boolean') {
          const err: any = new Error('autoTodo.enabled 必须是布尔值');
          err.status = 400;
          throw err;
        }
        next.autoTodo = { ...(next.autoTodo || {}), enabled };
      }
      return next;
    });
    const prefs = await readPreferences();
    res.json({ ok: true, autoTodo: { enabled: prefs.autoTodo } });
  });

  // ===== AI Analysis =====

  // ===== AI 自动待办 =====
  //
  // 把「这条留痕要不要生成待办」交给 AI 判断，但机制上必须有刹车：
  //   · 一次分析最多产出 1 条（AI 只返回一个 todo 字段）
  //   · 幂等靠 record.todoId：重分析只更新文本，绝不新建第二条
  //   · 老师删掉的那条**不再重建**（否则等于跟他对着干）
  //   · 已有高度相似的未完成待办就不再加（认领它，避免重复）
  //   · 总开关关掉时，这段代码完全不碰待办文件
  //
  // 这个函数在调用方（analyzeRecord）已经持有的写锁里跑；它自己不再取锁
  // （withDataLock 可重入，但少一层更清楚）。它会就地修改 record.todoId，
  // 调用方随后把 record 写回，两者在同一个锁内完成。

  function normalizeTodoText(s: string): string {
    return String(s || '').replace(/[\s，。、,.:：;；!！?？~～\-—（）()【】\[\]]/g, '').toLowerCase();
  }

  /** 文本高度相似 = 去标点后完全相等，或一方包含另一方（都要求至少 4 个字，避免短串误判） */
  function isSimilarTodo(a: string, b: string): boolean {
    const x = normalizeTodoText(a), y = normalizeTodoText(b);
    if (!x || !y) return false;
    if (x === y) return true;
    return x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x));
  }

  async function syncTodoFromAnalysis(record: JournalRecord, suggestion: AnalysisResult['todo']) {
    const prefs = await readPreferences();
    if (!prefs.autoTodo) return;

    const file = path.join(配置, '待办.json');
    const todos = await readTodosForUpdate();

    // 1) 这条留痕以前生成过待办
    if (record.todoId) {
      const mine = todos.find(t => t.id === record.todoId);
      if (!mine) return;              // 老师把它删了 → 不再重建
      if (!suggestion) return;        // AI 现在觉得不需要了 → 也不擅自删掉老师可能要做的
      if (mine.text !== suggestion.text || (mine.reason || '') !== suggestion.reason) {
        mine.text = suggestion.text;
        mine.reason = suggestion.reason;
        await ensureDir(配置);
        await writeJson(file, todos);
      }
      return;
    }

    if (!suggestion) return;          // 绝大多数记录走这里：AI 判断不需要，什么都不做

    // 2) 已有相似的未完成待办 → 认领它，别再堆一条
    const dup = todos.find(t => !t.completed && isSimilarTodo(t.text, suggestion.text));
    if (dup) { record.todoId = dup.id; return; }

    // 3) 新建。先写待办再写记录（调用方随后写）：万一记录写失败，
    //    下次分析会被上面的相似查重认领，不会变成两条。
    const todo: TodoItem = {
      id: `td_${Date.now()}_${randomUUID().slice(0, 6)}`,
      text: suggestion.text,
      completed: false,
      createdAt: now(),
      source: 'ai',
      fromRecord: record.id,
      reason: suggestion.reason,
    };
    todos.push(todo);
    await ensureDir(配置);
    await writeJson(file, todos);
    record.todoId = todo.id;
  }

  async function analyzeRecord(record: JournalRecord) {
    const roster = await readJson<any[]>(path.join(配置, '学生名单.json'), []);
    const names = roster.map(s => s.name);

    // record.photos 里存的是 /api/photo/<文件名>，还原成磁盘绝对路径交给 AI 读图。
    // 用 basename 兜一层，避免历史数据里的路径形式不一致。
    const photoPaths = (record.photos || [])
      .map((u: string) => path.join(照片目录, path.basename(String(u))))
      .filter(Boolean);

    // 回写时要按 id 定位记录。record.time 就在手上，推导出日期当提示，
    // 省掉一次「遍历所有日期文件」的全量扫描（慢，而且是在锁内做的）。
    const timeMs = new Date(record.time).getTime();
    const dateHint = isNaN(timeMs) ? undefined : localDate(new Date(timeMs));

    const result = await analyzeText(record.text, names, photoPaths); // 锁外：AI 调用很慢
    if (!result) {
      // 没配 AI 不算「失败」—— 那只是没启用这个功能，不该给每条记录挂错误标记。
      if (!aiConfigured()) return;
      // 分析失败（超时/限流/网络）。记录本身已经落盘了，不能因为分析失败就丢；
      // 但要留个标记，让前端能区分「还在分析」和「试过但失败了」——
      // 否则用户会一直对着「AI 分析中…」干等。
      await withDataLock(async () => {
        const found = await findRecord(record.id, dateHint);
        if (!found) return;
        found.record.analyzeError = 'AI 分析失败（接口超时或限流），可手动重试';
        found.record.updatedAt = now();
        const records = await getDayRecords(found.date);
        records[found.index] = found.record;
        await saveDayRecords(found.date, records);
      });
      return;
    }

    // 锁内：只做「读-改-写」，毫秒级
    const affected = await withDataLock(async () => {
      const found = await findRecord(record.id, dateHint);
      if (!found) return [];

      found.record.students = result.students;
      found.record.category = result.category;
      found.record.tags = result.tags;
      found.record.analyzed = true;
      delete found.record.analyzeError; // 重试成功后清掉失败标记
      found.record.updatedAt = now();

      // 待办生成放在**同一次锁**里：它会就地写 record.todoId，紧接着记录一起落盘，
      // 不会出现「待办建了但记录上没记 id」的中间态（那会导致下次分析又建一条）。
      await syncTodoFromAnalysis(found.record, result.todo);

      const records = await getDayRecords(found.date);
      records[found.index] = found.record;
      await saveDayRecords(found.date, records);
      return found.record.students;
    });

    // 重算学生档案（幂等，重复分析不会重复累计）。锁外调用 —— 它自己会取锁，嵌套会死锁。
    await rebuildStudentProfiles(affected);
  }

  // POST /api/analyze — 手动触发分析
  app.post('/api/analyze', async (req, res) => {
    const { id } = req.body;
    const found = await findRecord(id);
    if (!found) return res.status(404).json({ error: '记录不存在' });
    await analyzeRecord(found.record);
    const updated = await findRecord(id);
    res.json(updated?.record);
  });

  // ===== 统一错误处理（必须是最后一个）=====
  // 不回堆栈：默认处理器在非 production 下会把 err.stack 渲染进 HTML，
  // 里面含服务端绝对路径与行号（实测畸形 Cookie 能拿到 index.ts:38 这样的路径）。
  app.use((err: any, _req: any, res: any, _next: any) => {
    // body-parser / multer 这类中间件抛的错带 status（400 格式错、413 太大），
    // 传下来时要尊重它，不能一律 500。
    const status = Number(err?.status || err?.statusCode) || 500;
    console.error('[请求处理失败]', status, err?.message || err);
    if (res.headersSent) return;
    res.status(status).json({
      error: status === 413 ? '内容过大' : status === 400 ? '请求格式不正确' : '服务器内部错误',
    });
  });

  return app;
}

// 全局安全网：任何漏网的异步异常都记日志。
// unhandledRejection 只记不退出 —— 单个请求的 Promise 出问题不该让整个服务停摆，
// 而且真正的补救是每个 async 路由都被自动包了 catch(next)（见 createApp 开头），
// 走到这里已经是极罕见情况。
process.on('unhandledRejection', (reason) => {
  console.error('[未捕获的 Promise 异常]', reason);
});
// uncaughtException 必须记完日志就退出：Node 官方明确说进程此后处于未定义状态，
// 继续跑等于带病服务（半死的状态比直接重启更难排查）。而「任务计划程序 + 每分钟重启」
// 正是靠进程退出兜底的 —— 实测启动时端口被占用，原先只打日志、退出码 0，
// 服务其实一直没起来，任务计划程序却认为它运行正常，永远不会重试。
process.on('uncaughtException', (err) => {
  console.error('[未捕获的异常]', err);
  process.exit(1);
});

if (require.main === module) {
  const app = createApp();
  const PORT = process.env.PORT || 4000;
  const server = app.listen(PORT, () => {
    console.log(`班务日志已启动: http://localhost:${PORT}`);
  });
  // 监听失败（端口被占用 / 无权限绑定）默认会抛成 uncaughtException。
  // 显式处理是为了给出可读的原因，并确保以非 0 退出，让任务计划程序触发重启。
  server.on('error', (err: any) => {
    console.error(`[启动失败] 端口 ${PORT} 无法监听：${err?.message || err}`);
    process.exit(1);
  });
}

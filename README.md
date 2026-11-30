# 班务日志 · banwu-log

> 班主任的班务记录工具：手机或电脑打开网页记一笔，服务端自动调 AI 识别学生、分类、打标签并归档。
>
> 这个仓库是公开版本，**不含任何班级数据、学生名单或 API Key**。所有数据都由使用者保存在自己的电脑上。

## 功能

- **今日**：生日提醒、待办、扣分预警、今日/本周记录数、节假日倒计时
- **日常**：快速记一笔（支持照片、语音输入）、请假 / 违纪 / 积分台账、课程表
- **留痕**：全文搜索、按分类筛选、编辑、隐藏、查看照片
- **学生**：每人一个档案，含记录、台账、成绩分析、学期评语
- **手机优先**：PWA + 离线队列，断网时先存在手机里，恢复网络后自动补传
- **AI 可选**：接入 DeepSeek 后自动识别涉及的学生、分类、标签，并生成待办和学期评语；不配 Key 也能正常记录

## 技术栈

- 服务端：Express + TypeScript，用 `tsx` 直接运行，无需编译
- 前端：纯 HTML / CSS / JS，无构建步骤，移动端优先
- 存储：文件系统 JSON（原子写、损坏文件自动隔离），无数据库
- 鉴权：可选访问口令（HttpOnly Cookie / Bearer），默认关闭
- AI：OpenAI 兼容接口，默认 DeepSeek `deepseek-flash`

## 快速开始

需要 Node.js ≥ 18、pnpm ≥ 8。

```bash
git clone https://github.com/Lightupdown/banwu-log.git
cd banwu-log
pnpm install
cp .env.example .env
# 编辑 .env，至少设置 DATA_DIR
pnpm start
```

浏览器打开 <http://localhost:4000>。

### 配置

`.env` 里唯一必填的是数据目录（必须放在项目目录之外）：

```ini
DATA_DIR=D:\班务数据
# macOS / Linux 例：DATA_DIR=/Users/you/班务数据
```

可选配置：

```ini
PORT=4000

# AI 分析；不填也能正常记录，只是没有自动识别
DEEPSEEK_API_KEY=
AI_MODEL=deepseek-flash
AI_BASE_URL=

# 访问口令；不填 = 打开网页直接进
ACCESS_TOKEN=
```

更完整的安装、手机访问、备份、Windows 开机自启和常见问题，见 [使用说明.md](使用说明.md)。

## 数据与隐私

- 所有记录、学生档案、成绩、台账、照片都在 `DATA_DIR` 里，**不会写进本仓库**。
- 不填 `DEEPSEEK_API_KEY` 时，软件不会向任何外部服务发送内容。
- 填了 Key 后：
  - 保存一条记录时，会把**记录文字**、**学生名单（姓名）**，以及有照片时**最多 3 张压缩图片**发给 DeepSeek；
  - 生成学期评语时，会把该生的档案摘要和相关记录发给 DeepSeek。
- 默认没有账号体系。需要门槛就设 `ACCESS_TOKEN`。局域网走的是明文 HTTP，**不要把服务直接暴露到公网**；确需外网访问，请使用私有网络（如 Tailscale）并设置足够长的口令。
- 本项目面向未成年人相关数据，使用时请自行遵守所在学校和教育主管部门的数据管理规定。

## 开发与测试

```bash
pnpm dev                         # 开发模式（tsx watch）
pnpm test                        # Vitest，258 个 API 用例
pnpm exec tsc --noEmit           # 类型检查
node 工具/smoke-test.mjs          # 真实浏览器冒烟（需要本机安装 Chrome）
```

测试全部使用临时数据目录（`createApp(tmpDir)`），不会碰真实数据。

## 目录结构

```
服务端/
  index.ts               Express 入口、全部接口与文件存储
  ai.ts                  AI 分析 / 评语生成
  backfill-analysis.ts   补分析历史记录（npx tsx）
  backup.ps1 / backup.sh 数据备份
  start-windows.ps1      Windows 开机常驻脚本
  __tests__/             Vitest API 测试
页面/
  index.html             单页应用入口
  css/app.css            全部样式
  js/*.js                前端脚本（加载顺序固定）
  sw.js / manifest.json  PWA
工具/
  smoke-test.mjs         前端冒烟测试
  生成图标.py            PWA 图标生成
.githooks/pre-commit     提交前密钥 / 数据文件检查
```

## 安全约定

- `.env`、`*.xlsx`、数据目录、日志、`*.pem` / `*.key` 都已写进 `.gitignore`。
- `pnpm install` 会自动把 Git hooks 指向 `.githooks/`。提交前会拦截：
  - `.env`、Excel、私钥、日志等文件；
  - `原始记录/`、`学生档案/`、`配置/` 等数据目录；
  - `sk-` 开头的 Key、GitHub Token、私钥头，以及行首的 `DEEPSEEK_API_KEY=真实值` 这类写法。
- 这只防常见误操作。**真实学生姓名、家长电话、住址仍可能藏在普通代码或文档里**，提交前请自己过一眼。
- 如果发现密钥已经提交：先在对应平台吊销/轮换，再清理历史。只删文件不够，历史提交里仍然可见。

## 许可

本项目采用 [MIT License](LICENSE)。

你可以自由使用、修改、分发，包括商业使用，但需保留版权声明和许可声明。软件按“现状”提供，不附带担保。

## 说明

这个项目最初是为一位高中班主任的日常班务记录而写，后来整理成可以独立部署的版本。仓库中的测试数据（姓名、学号、电话）均为占位值，不对应任何真实学生。

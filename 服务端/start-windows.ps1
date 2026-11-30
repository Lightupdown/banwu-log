# 班务日志 · Windows 服务端启动脚本
#
# 由「任务计划程序」调用，让服务端常驻。
# 手动跑：powershell -NoProfile -ExecutionPolicy Bypass -File "服务端\start-windows.ps1"
#
# 【重要】本文件必须以 UTF-8 with BOM 保存。
# Windows PowerShell 5.1 在没有 BOM 时会按系统 ANSI 码页（中文系统是 GBK）读取脚本，
# 里面的中文路径会变成乱码导致启动失败。仓库里这份已经带 BOM，改动后请勿另存为无 BOM。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot        # 仓库根目录
$app = $PSScriptRoot                            # 服务端目录
Set-Location $root

$log = Join-Path $root 'server.log'
function Write-Log($msg) {
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg" | Add-Content -Path $log -Encoding UTF8
}
# 手动跑时窗口一闪而过，只写日志看不见原因，所以同时打到控制台
function Fail($msg) {
    Write-Log $msg
    Write-Host $msg -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $root '.env'))) {
    Fail '[错误] 找不到 .env。请复制 .env.example 为 .env，填好 DATA_DIR 和 DEEPSEEK_API_KEY。'
}

$tsx = Join-Path $root 'node_modules\.bin\tsx.cmd'
if (-not (Test-Path -LiteralPath $tsx)) {
    Fail '[错误] 依赖没装。请先在仓库目录执行 pnpm install。'
}

# 日志轮转： *>> 是纯追加，常驻服务跑几个月会把 server.log 撑到几十 MB。
# 启动时超过 5MB 就滚成 server.log.1（只留一代，够定位最近一次启动的问题）。
if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 5MB)) {
    Move-Item -LiteralPath $log -Destination "$log.1" -Force
}

Write-Log '启动班务日志服务端...'

# 【必须】统一日志文件的编码，否则 server.log 里是两种编码混在一起的乱码。
# 机理：$ErrorActionPreference 那段用的 `*>> $log` 是 PS 5.1 的 Out-File -Append，
# 而 PS 5.1 的 Out-File 默认编码是 **UTF-16LE**；上面 Write-Log 用的是 Add-Content -Encoding UTF8。
# 于是 node 输出的中文在日志里变成「h t t p : / /」这种字符间夹空格的乱码
# （UTF-16LE 的 NUL 被当可见字符），真出故障时根本读不出原因 —— 这个坑实际踩过。
# 改 Out-File 的默认参数比改重定向写法安全：不动 `*>>` 的流语义。
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'

# 让本脚本读 native 子进程输出时也按 UTF-8 解码（node 写的就是 UTF-8）
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# 【必须】PowerShell 5.1 会把「native 命令写到 stderr 的内容」升级成终止性错误，
# 而终止时会把子进程一并杀掉。后果：tsx 只要吐一次告警或错误栈，服务端就被当场干掉，
# 而任务计划程序配了失败自动重启 —— 于是变成每分钟重启一次的无限循环。
# PowerShell 7.3+ 已经改掉这个行为，所以这个坑在 PowerShell 7 上**测不出来**。
# 这里把偏好降到 Continue，让 stderr 老老实实进日志。
$ErrorActionPreference = 'Continue'
& $tsx (Join-Path $app 'index.ts') *>> $log
$ErrorActionPreference = 'Stop'

# 拿不到退出码时按失败(1)算：实测 exit $null 会变成退出码 0，
# 任务计划程序会当成「上次运行成功」，既不报警也不重启。
$code = 1
if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE }
Write-Log "服务端退出，退出码 $code"
exit $code

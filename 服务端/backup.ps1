# 班务数据备份（Windows 版，对应 backup.sh）
#
# 把数据目录打包成 zip，只保留最近 30 份。
# 手动跑：powershell -NoProfile -ExecutionPolicy Bypass -File "服务端\backup.ps1"
# 定时跑：任务计划程序，每天 22:47（和 Linux 那边 cron 的习惯保持一致）
#
# 【重要】本文件必须以 UTF-8 with BOM 保存，原因见 start-windows.ps1 顶部说明。

param(
    [string]$DataDir,
    [string]$BackupDir,
    [int]$Keep = 30
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Fail($msg) {
    Write-Host $msg -ForegroundColor Red
    exit 1
}

# 数据目录优先级：命令行参数 > 环境变量 > .env 里的 DATA_DIR
# 读 .env 是为了和服务器共用同一处配置，免得改了两边不一致。
if (-not $DataDir) { $DataDir = $env:DATA_DIR }
if (-not $DataDir) {
    $envFile = Join-Path $root '.env'
    if (Test-Path -LiteralPath $envFile) {
        # 【必须】显式 -Encoding UTF8。PS 5.1 的 Get-Content/Select-String 对**没有 BOM** 的文件
        # 按系统 ANSI 码页解码（中文系统是 GBK）。而 Win10 记事本存 .env 默认就是「UTF-8 无 BOM」，
        # 于是 DATA_DIR=D:\班务数据 会被读成乱码，备份直接报「数据目录不存在」，且看不出原因。
        # Get-Content -Encoding UTF8 对「有 BOM」和「无 BOM」两种文件都能正确读。
        $envText = Get-Content -LiteralPath $envFile -Raw -Encoding UTF8
        if ($envText -match '(?m)^\s*DATA_DIR\s*=\s*(.*)$') {
            $DataDir = $Matches[1].Trim().Trim('"').Trim("'")
        }
    }
}
if (-not $DataDir) {
    # 不要兜底到 $env:USERPROFILE —— 计划任务以 SYSTEM 身份运行时它是
    # C:\Windows\system32\config\systemprofile，那个目录必然不存在，报错会更难懂。
    Fail '[错误] 没找到数据目录。请确认仓库根目录下的 .env 里写了 DATA_DIR=D:\班务数据'
}

if (-not $BackupDir) {
    $BackupDir = $env:BACKUP_DIR
    if (-not $BackupDir) { $BackupDir = "$DataDir-backups" }
}

if (-not (Test-Path -LiteralPath $DataDir)) {
    Fail "[错误] 数据目录不存在: $DataDir"
}

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$target = Join-Path $BackupDir "班务数据-$stamp.zip"

# -Force：PS 5.1 的 Compress-Archive 遇到同名目标文件会直接报错（同一秒连跑两次就会撞上）
try {
    Compress-Archive -Path $DataDir -DestinationPath $target -CompressionLevel Optimal -Force
} catch {
    Fail "[错误] 打包失败，已保留旧备份: $_"
}

# 先确认新包真的写出来了，再删旧包 —— 否则磁盘满/文件被占用时会留下坏包又删掉好备份
if (-not (Test-Path -LiteralPath $target)) {
    Fail "[错误] 备份包没生成，已保留旧备份: $target"
}
$newSize = (Get-Item -LiteralPath $target).Length
if ($newSize -eq 0) {
    Fail "[错误] 备份包是空的，已保留旧备份: $target"
}

# 只保留最近 $Keep 份
$old = Get-ChildItem -LiteralPath $BackupDir -Filter '班务数据-*.zip' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $Keep
if ($old) { $old | Remove-Item -Force }

$sizeMB = [math]::Round($newSize / 1MB, 1)
Write-Host "备份完成: $target ($sizeMB MB)" -ForegroundColor Green

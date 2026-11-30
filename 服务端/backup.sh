#!/bin/bash
# 班务数据备份：打包数据目录，保留最近 30 份
# 用法: bash 服务端/backup.sh
# cron 示例（每天 22:47）: 47 22 * * * cd /path/to/班级成长手册 && bash 服务端/backup.sh >> backup.log 2>&1
set -e

DATA_DIR="${DATA_DIR:-$HOME/班务数据}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/班务数据-backups}"

if [ ! -d "$DATA_DIR" ]; then
  echo "数据目录不存在: $DATA_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
ts=$(date +%Y%m%d-%H%M%S)
target="$BACKUP_DIR/班务数据-$ts.tar.gz"
tar -czf "$target" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"

# 只保留最近 30 份
ls -t "$BACKUP_DIR"/班务数据-*.tar.gz 2>/dev/null | tail -n +31 | xargs rm -f

echo "备份完成: $target ($(du -h "$target" | cut -f1))"

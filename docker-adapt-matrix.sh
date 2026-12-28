#!/usr/bin/env bash
# 逐个边界版本跑体检（容器内）。
set -uo pipefail
failed=0
for v in 0.4.0-rc.1 0.3.0-rc.5 0.3.0-rc.3 0.3.0-rc.2 0.2.2-rc.2 0.2.1-rc.2; do
  echo "##### $v #####"
  bash /repo/docker-adapt-check.sh "$v" 2>&1 | grep -E 'TSC_EXIT|error TS|TYPECHECK_|Tests +[0-9]|TESTS_|INSTALL_FAILED' || failed=1
done
exit "$failed"

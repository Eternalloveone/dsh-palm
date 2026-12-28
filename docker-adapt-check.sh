#!/usr/bin/env bash
# 在容器里评估 dsh-palm 与 DSH SDK 的兼容性（安装 / typecheck / 单测）。
# 用法：bash docker-adapt-check.sh [目标版本]   （默认使用工作区固定的 SDK）
set -uo pipefail
. /repo/docker-adapt-lib.sh

TARGET="${1:-}"
WORK=/w
copy_sources "$WORK"
cd "$WORK"

# 单测里有一批读仓库根（README 同步、tools/budget.json、architecture 守卫的
# dep-cycles 脚本）。容器里只拷了 package 目录；这里补齐根布局，避免与 SDK 无关的假红。
mkdir -p /tools /packages
cp /repo/tools/budget.json /repo/tools/dep-cycles.mjs /tools/
mkdir -p /tools/mobile-perf /scripts
cp /repo/tools/mobile-perf/*.mjs /repo/tools/mobile-perf/budget.json /tools/mobile-perf/
cp /repo/scripts/release.mjs /scripts/
cp /repo/README.md /README.md
ln -sfn /w /packages/dsh-palm

echo "=== 目标：${TARGET:-(工作区 SDK)} ==="
TARGET="$TARGET" node -e '
const fs = require("fs");
const target = process.env.TARGET || "";
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
if (target && !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(target)) throw Error("Expected an exact DSH version");
// 各包随宿主同步发布。缺包时让 npm 明确报错，避免混入别的版本得到假绿结果。
for (const name of Object.keys(pkg.devDependencies ?? {})) {
  if (!name.startsWith("@deepseek-ai/dsh-")) continue;
  if (target) pkg.devDependencies[name] = target;
  console.log("  " + name.padEnd(46) + pkg.devDependencies[name]);
}
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
' || exit 2

echo "=== npm install ==="
if ! npm install --no-audit --no-fund --legacy-peer-deps >/tmp/adapt-install.log 2>&1; then
  echo "INSTALL_FAILED"
  grep -E 'notarget|ETARGET|E404|404 Not Found|ERESOLVE' /tmp/adapt-install.log | head -10
  exit 2
fi
echo "install ok"

echo "=== typecheck ==="
npx tsc -p tsconfig.json --noEmit --composite false >/tmp/adapt-tsc.log 2>&1
TSC_EXIT=$?
echo "TSC_EXIT=$TSC_EXIT errors=$(grep -c 'error TS' /tmp/adapt-tsc.log)"
grep 'error TS' /tmp/adapt-tsc.log | head -30

echo "=== 单测 ==="
npx vitest run >/tmp/adapt-vitest.log 2>&1
VITEST_EXIT=$?
echo "VITEST_EXIT=$VITEST_EXIT"
grep -E 'Test Files|Tests +[0-9]' /tmp/adapt-vitest.log | head -3
# vitest 的输出带 ANSI 颜色，先剥掉再找失败用例名
sed -e 's/\x1b\[[0-9;]*m//g' /tmp/adapt-vitest.log > /tmp/adapt-vitest.plain.log
grep -E '× |FAIL ' /tmp/adapt-vitest.plain.log | head -20
echo "--- vitest tail ---"
tail -12 /tmp/adapt-vitest.plain.log

echo "=== 结论 ==="
[ $TSC_EXIT -eq 0 ] && echo "TYPECHECK_PASS" || echo "TYPECHECK_FAIL"
[ $VITEST_EXIT -eq 0 ] && echo "TESTS_PASS" || echo "TESTS_FAIL"
# 退出码才是 adapt-matrix 判通过的唯一依据：只 echo 不 exit，会让「测试挂了」
# 也报「全部通过」（2026-12-15 预检发现的假绿门禁）。
if [ $TSC_EXIT -ne 0 ] || [ $VITEST_EXIT -ne 0 ]; then exit 1; fi

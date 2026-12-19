#!/usr/bin/env bash
# 本地一键部署洛雪聚合音源到 Cloudflare Pages（不依赖 GitHub Actions）
#
# 用法：
#   bash deploy-lx.sh            # 直接部署当前 lx.js（线上已是最新时用）
#   bash deploy-lx.sh --rebuild  # 先跑实测 + 重建，再部署
#
# CF token 位置：/workspace/dsh-harness/.env（CLOUDFLARE_API_TOKEN）
# 坑：该 .env 里的 CLOUDFLARE_ACCOUNT_ID=fb907... 是错的，token 真实账号是 tel9980，
#     故此处用 token whoami 得到的正确 ACCOUNT_ID 覆盖。

set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="/workspace/dsh-harness/.env"
# token 真实账号（wrangler whoami 得到）；不要改用 .env 里的 fb907...
ACCOUNT_ID="7362bcc9f4ecec8318bceefe1cc53b28"
PROJECT="lunatv-config-api"

if [ ! -f "$ENV_FILE" ]; then
  echo "❌ 找不到 $ENV_FILE" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "❌ CLOUDFLARE_API_TOKEN 为空" >&2
  exit 1
fi

cd "$REPO"

if [ "${1:-}" = "--rebuild" ]; then
  echo "==> 逐源实测（真调 musicUrl + 探活）"
  (cd lx && node test_sources.js --concurrency 5)
  echo "==> 重建聚合产物（实测门禁）"
  (cd lx && node build_lx.js --verify --min-platforms 3)
  cp lx/dist/lx.js lx.js
fi

test -s lx.js || { echo "❌ lx.js 不存在" >&2; exit 1; }
echo "==> 待部署锚点: $(grep -m1 '构建锚点' lx.js)"

echo "==> 组装完整 dist（Pages 整站替换，文件须带齐）"
rm -rf dist && mkdir -p dist
cp CORSAPI/_worker.js dist/_worker.js
cp jin18.json jingjian.json LunaTV-config.json meta.json proxy-allowlist.json dist/
cp lx.js dist/lx.js
for f in live.m3u live.txt live-meta.json; do
  [ -e "$f" ] && cp "$f" dist/
done
ls -l dist/

echo "==> 部署到 Cloudflare Pages"
npx --yes wrangler@3.114.1 pages deploy dist \
  --project-name="$PROJECT" --branch=main --commit-dirty=true

echo "==> 冒烟验证线上产物"
node -e "
require('https').get('https://hy.663.de5.net/lx/lx.js?cb='+Date.now(),r=>{
  let d='';r.on('data',c=>d+=c);r.on('end',()=>{
    const m=d.match(/\/\* 构建锚点:.*?\*\//);
    console.log('HTTP',r.statusCode,'锚点:',m?m[0]:'(未找到)');
    if(r.statusCode!==200||!/构建锚点/.test(d))process.exit(1);
  })
}).on('error',e=>{console.error(e);process.exit(1)})
"

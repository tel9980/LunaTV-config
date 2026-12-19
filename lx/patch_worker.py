#!/usr/bin/env python3
"""
patch_worker.py —— 给 LunaTV-config 的 CORSAPI/_worker.js 打路线 B 补丁。

变更两处：
  1. handleRequest：在 liveHit 之后加 /lx/lx.js 路由（必须在短别名匹配之前拦截，
     否则 'lx.js' 会被当成短别名 'lx' + .js 吞掉）。返回 dist/lx.js 的内容，
     带 application/javascript 与 CORS 头。内容优先读 ASSETS，便于静态部署。
  2. handleHomePage：在「其它」小节前插入「洛雪音乐音源」小节，给出导入地址与合规声明。

用法：
  python3 patch_worker.py /path/to/_worker.js [/path/to/output.js]
不传 output 时原地修改（会先备份为 _worker.js.bak）。
"""
import sys
import re
from pathlib import Path

ROUTE_ANCHOR = """  const liveHit = pathname.match(/^\\/live(?:-meta)?\\.(m3u8?|txt|json)\\/?$/i)
  if (liveHit) return handleLive(request, liveHit, env)

"""

ROUTE_ADD = """  const liveHit = pathname.match(/^\\/live(?:-meta)?\\.(m3u8?|txt|json)\\/?$/i)
  if (liveHit) return handleLive(request, liveHit, env)

  // 洛雪聚合音源（路线 B）：/lx/lx.js —— 必须在短别名之前拦截，否则 lx.js 会被当别名吞掉
  if (pathname === '/lx/lx.js' || pathname === '/lx.js') {
    const assetRes = await asset(env, 'lx.js')
    if (assetRes) {
      return new Response(assetRes.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          ...CORS_HEADERS
        }
      })
    }
    return errorResponse('lx.js not deployed', { hint: '把 dist/lx.js 放到 Pages 静态目录' }, 404)
  }

"""

HOME_ANCHOR = """<h2>其它</h2>
<ul>"""

HOME_ADD = """<h2>洛雪音乐音源（聚合）</h2>
<p style="font-size:13px">
在线导入地址：<code>${origin}/lx/lx.js</code>。把该地址粘贴到洛雪音乐「设置 → 音源管理 → 自定义源 → 在线导入」。
</p>
<p style="font-size:13px">
本源仅做技术聚合与转发，不托管、不解码、不缓存任何音频内容；源脚本来自公开项目，
可用性与版权由上游及最终使用者自行负责。请勿用于商业用途，并遵守洛雪协议（24 小时内清除版权数据）。
</p>

<h2>其它</h2>
<ul>"""


def main():
    if len(sys.argv) < 2:
        print('用法: python3 patch_worker.py <_worker.js> [output.js]')
        sys.exit(2)
    src = Path(sys.argv[1])
    code = src.read_text(encoding='utf-8')

    if ROUTE_ANCHOR not in code:
        print('FAIL: 找不到路由插入锚点（handleRequest 的 liveHit 段），可能 Worker 版本不同')
        sys.exit(1)
    if HOME_ANCHOR not in code:
        print('FAIL: 找不到首页插入锚点（handleHomePage 的「其它」小节）')
        sys.exit(1)
    if '/lx/lx.js' in code:
        print('SKIP: Worker 已包含 /lx/lx.js 路由')

    code = code.replace(ROUTE_ANCHOR, ROUTE_ADD, 1)
    code = code.replace(HOME_ANCHOR, HOME_ADD, 1)

    out = Path(sys.argv[2]) if len(sys.argv) > 2 else src
    if out == src:
        bak = src.with_suffix(src.suffix + '.bak')
        bak.write_text(src.read_text(encoding='utf-8'), encoding='utf-8')
        print('备份: ' + str(bak))
    out.write_text(code, encoding='utf-8')
    print('补丁完成: ' + str(out))


if __name__ == '__main__':
    main()

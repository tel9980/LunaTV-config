# lx-route-b —— 路线 B：在线聚合音源

把公开洛雪音源脚本聚合成一个「自定义源」，通过 Cloudflare Worker 路由 `/lx/lx.js` 提供在线导入。
不做服务端音频抓取，不缓存/解码/托管任何音频内容，只转发源脚本与在客户端解析出的直链。

## 文件

| 文件 | 作用 |
|---|---|
| `lx-sources-pool.json` | 音源清单（17 个公开源）与健康过滤规则 |
| `engine.template.js` | 聚合引擎模板（子源独立沙箱、并发竞速、试听判定、熔断），来自 `ZiChuanLan/lx-aggregate` |
| `build_lx.js` | 构建器：拉源 → 改写 lx 引用 → 注入模板 → 产物 `dist/lx.js` |
| `verify_lx.js` | 健康门禁：CSP 静态检查 + init 注册检查；`--probe` 为软诊断 |
| `lx-weekly.yml`（在仓库 `.github/workflows/`） | GitHub Actions 每周构建 + 自行部署整站（北京周日 02:30） |
| `patch_worker.py` | 给 LunaTV-config 的 `_worker.js` 打 `/lx/lx.js` 路由 + 首页小节补丁 |
| `COMPLIANCE.md` | 合规边界说明 |

## 构建

```bash
node build_lx.js              # 正常构建（按上游 health-state 剔除失效源）
node build_lx.js --all        # 跳过健康过滤
node build_lx.js --only helloworld --verify   # 只打包一个源并跑门禁
node verify_lx.js dist/lx.js --min-platforms 3  # 单独跑门禁
node verify_lx.js dist/lx.js --probe            # 软诊断：真调一次 musicUrl
```

产物头部有构建锚点 `upstream=… health=… sources=N`，两台机器数字不一致时先比这三行。

## 接入 Worker

```bash
python3 patch_worker.py /path/to/_worker.js       # 原地修改，自动备份 .bak
# 把 dist/lx.js 放到 Pages 静态目录（asset(env,'lx.js') 能读到的位置）
```

导入地址：`<你的 Worker 域名>/lx/lx.js`，粘贴到洛雪「设置 → 音源管理 → 自定义源 → 在线导入」。

## 自测结果（2026-12-19）

- 全量构建：13 个源入包（flower/grass/huibq/hyw 被上游健康状态判为「异常」剔除；yuningxi 未检测但纳入）。
- 硬门禁：CSP 检查 PASS、5 平台 init 注册 PASS、退出码 0。
- 修复记录：`String.replace` 的字符串 replacement 会误解析混淆源里的 `$'`/`$&`，已改为函数式 replacement。

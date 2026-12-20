# lx-route-b —— 路线 B：在线聚合音源

把公开洛雪音源脚本聚合成一个「自定义源」，通过 Cloudflare Worker 路由 `/lx/lx.js` 提供在线导入。
不做服务端音频抓取，不缓存/解码/托管任何音频内容，只转发源脚本与在客户端解析出的直链。

## 文件

| 文件 | 作用 |
|---|---|
| `lx-sources-pool.json` | 音源清单（17 个公开源）与健康过滤规则 |
| `engine.template.js` | 聚合引擎模板（子源独立沙箱、并发竞速、试听判定、熔断），来自 `ZiChuanLan/lx-aggregate` |
| `build_lx.js` | 构建器：拉源 → 改写 lx 引用 → 注入模板 → 产物 `dist/lx.js` |
| `test_sources.js` | 逐源端到端实测：真实歌曲 id 调 `musicUrl` + Range GET 探活直链，产出 `lx-tested-good.json` |
| `verify_lx.js` | 健康门禁：CSP 静态检查 + init 注册检查；`--probe` 为软诊断（**假 id 会误报，勿据此收录**） |
| `lx-weekly.yml`（在仓库 `.github/workflows/`） | GitHub Actions 每天 05:30（北京）构建 + 自行部署整站（与直播源 05:00 错开） |
| `patch_worker.py` | 给 LunaTV-config 的 `_worker.js` 打 `/lx/lx.js` 路由 + 首页小节补丁 |
| `COMPLIANCE.md` | 合规边界说明 |

## 构建

```bash
node build_lx.js              # 正常构建（按上游 health-state 剔除失效源）
node build_lx.js --all        # 跳过健康过滤
node test_sources.js          # 先实测：真调 musicUrl + 探活，产出合格源清单
node build_lx.js --verify --min-platforms 3   # 构建：只收录实测通过的源
node verify_lx.js dist/lx.js --min-platforms 3  # 单独跑门禁
```

**收录规则**：默认只收录「实测通过」的源（`lx-tested-good.json`，24 小时内有效）。
`verify_lx.js --probe` 用固定假 id，子源取不到 id 时会拼出 `id=undefined` 的假阳性 URL，
**不能作为收录依据**；真正的可用性靠 `test_sources.js` 端到端验证。
`--no-tested` 可退回仅按 health 过滤（调试用），`--all` 跳过一切过滤。

产物头部有构建锚点 `upstream=… health=… tested=实测通过(N) sources=N`，两台机器数字不一致时先比这几行。

## 接入 Worker

```bash
python3 patch_worker.py /path/to/_worker.js       # 原地修改，自动备份 .bak
# 把 dist/lx.js 放到 Pages 静态目录（asset(env,'lx.js') 能读到的位置）
```

导入地址：`<你的 Worker 域名>/lx/lx.js`，粘贴到洛雪「设置 → 音源管理 → 自定义源 → 在线导入」。

## 自测结果（2026-12-19，实测门禁上线后）

- 逐源端到端实测 17 个源，**8 个通过**：feichangdao、fish、helloworld、jiexiang、qdy、qingliang、suyin、xinglan。
- 9 个剔除：changqing、flower、grass、huanyin、huibq、hyw、juhe、xinghai、yuningxi（真调 `musicUrl` 全平台拿不到合格直链）。
- 全量构建：8 个源入包；硬门禁 CSP PASS、5 平台 init 注册 PASS、退出码 0。
- 硬门禁：CSP 检查 PASS、5 平台 init 注册 PASS、退出码 0。
- 修复记录：`String.replace` 的字符串 replacement 会误解析混淆源里的 `$'`/`$&`，已改为函数式 replacement。

# LunaTV 配置编辑器
https://github.com/tel9980/LunaTV-config 

--- 

## 订阅地址

| 用途 | 地址 | 内容 |
|---|---|---|
| **干净版（无 18+，推荐）** | `https://hy.663.de5.net/sfw` | 全部非成人源 |
| 全量（含 18+） | `https://hy.663.de5.net/full` | 全部源（含成人） |
| 明文 JSON（调试用） | `https://hy.663.de5.net/sfw.json` | 同上，未编码 |
| 静态备份 | `https://raw.githubusercontent.com/tel9980/LunaTV-config/refs/heads/main/jin18.txt` | 干净版，Base58 |
| 直播源 | `https://hy.663.de5.net/live.m3u` | IPTV 播放列表（见下方直播小节） |

### ⚠️ 名字容易看反，认准 `/sfw`

| 名字 | 含义 |
|---|---|
| `jin18` / `sfw` | **剔除** 18+ 源 |
| `jingjian` / `full` | **全量**，含 18+ 源 |

`jingjian` 里的「精简」指**字段精简**（去掉 `_comment` 等内部标记），**不是**过滤成人内容。
历史上这两个名字误导过不少人，所以新增 `/sfw`、`/all` 两个更直白的别名。

### 怎么用

1. MoonTVPlus / LunaTV 后台 → 配置管理 → 配置订阅
2. 粘贴 `https://hy.663.de5.net/sfw`（**不要**带 `?format=...&source=...`，短路径里没有 `&`，不会被输入框截断）
3. 保存 → 后台自动拉取并解码（Base58）

> 客户端拉取超时是 15 秒；本服务冷启动实测 0.4–1.6 秒，正常不会超时。

## 阅读书源（Legado）

每周日 02:00 自动从上游聚合一次，不需要手动跑。

| 地址 | 内容 |
|---|---|
| `https://hy.663.de5.net/books/sfw` | **推荐**，无 18+，约 1850 条 |
| `https://hy.663.de5.net/books/full` | 全量含 18+，约 2240 条 |
| `https://hy.663.de5.net/books/meta` | 计数与上游状态，调试用 |

在「阅读」App 里：我的 → 书源管理 → 三点菜单 → 网络导入 → 粘贴上面的地址。
加 `?download=1` 会变成下载，适合导入到本地文件。

> 导入报 `Expected BEGIN_ARRAY but was STRING at line 1 column 1 path $`，说明拿到的不是 JSON 而是二进制。
> 这个坑 2026-12 修过：worker 曾直接吐 KV 里的预压缩 gzip 字节，边缘又按客户端声明的编码把
> `Content-Encoding` 摘掉，客户端就不解压、直接喂给 JSON 解析器。现在 `/books/*` 一律回明文，
> 压缩由 Cloudflare 边缘协商，`identity` 客户端也能直接拿到合法 JSON。

上游：`luanmuc/legado-book-sources`（日更主力）、`scaryburial/legado-book-sources`（补充）。合并时按书源地址去重，同站保留规则更全的那份；分组或名字带成人标记的划进 `full`，不划进 `sfw`。

**为什么书源走 KV 不走仓库**：全量 11.7MB、干净版 9.6MB，塞进 Pages 静态资产会让每次部署多传几十 MB；KV 单值上限 25MB，放得下，取用也不占部署体积。所以 `books-sfw.json` / `books-full.json` 已在 `.gitignore` 里，只提交几 KB 的 `books-meta.json`。KV 里只存明文一份，不再存预压缩副本——压缩交给边缘，省下的这份空间也避免了两边口径不一致。

## 直播源（IPTV）

每天 05:00（北京）自动从公开上游合并，按频道名去重，每个频道只留一条最优地址（优先 4K/高清、HTTPS、域名而非裸 IP）。

| 地址 | 内容 |
|---|---|
| `https://hy.663.de5.net/live.m3u` | **推荐**，m3u 播放列表 |
| `https://hy.663.de5.net/live.txt` | TVBox 直播源 txt 格式（`分组,#genre#` + `名称,地址`） |
| `https://hy.663.de5.net/live-meta.json` | 频道数、分组、上游状态，调试用 |

<!-- LIVE_STATS_START -->
当前快照：**3029 个频道 / 43 个分组**，播放列表 572KB（gzip 后 95KB），TXT 237KB。

生成于 2026-12-26 08:59:49 CST，上游 7/7 可用。
<!-- LIVE_STATS_END -->

用法：
- **播放器 / TVBox**：直接把 `live.m3u` 当直播源地址填进去（TiviMate、Kodi、IPTV Pro 都认）。
- **MoonTVPlus**：配置订阅里已自动带上 `lives` 块（顶层 `lives.live` / `lives.live_txt`），后台「直播源」里会直接出现这两条；也可以「远程播放列表」填 `live.m3u`。

上游：`Guovin/iptv-api`、`suxuang/myIPTV`、`zbefine/iptv`、`vbskycn/iptv`、`iptv-org`、`hujingguang/ChinaIPTV`、`fanmingming/live`。合并时按**频道名主干**去重——`湖南卫视`、`湖南卫视4K`、`湖南卫视高清` 视为同一个台，只保留画质最高那条，所以台数会显著少于上游条目总数（本次 4753 条合并成 2217 个台）。

**国内不可看过滤**：上游标了 `[Geo-blocked]` / 锁区 / 海外版的频道、明确的境外国际频道（BBC、CNN、RT 系列、NHK World、CCTV4美洲/欧洲、翡翠台北美版等）以及境外 FAST 平台源站（SamsungTVPlus 的 `i.mjh.nz`、`jmp2.uk` 等）一律不收录；`CCTV-4 中文国际`、港澳台本地台、省级国际频道、上海外语等国内可看的保留。过滤数记在 `live-meta.json` 的 `filterStats.geo`。

**为什么直播源进仓库、书源进 KV**：直播产物只有 414KB（gzip 76KB），随 Pages 打包很方便；书源 9.6/11.7MB，必须走 KV。

**门禁**：上游成功数 < 2、频道数 < 300、或比上次跌超 25%，本轮不写文件、不部署，CI 失败并开 issue（label `live`）。

## 自动化流程

每天北京时间 01:00 由 GitHub Actions 跑一轮：

```
5 个上游清单 → 上游健康门禁（≥2 个上游成功才继续）
   → 合并去重 → 逐个探活（?ac=videolist 优先）
   → 更新源池 sources-pool.json / 成人清单 adult.json
   → 健康门禁检查 → 派生 jingjian/jin18/meta/白名单
   → Base58 编码 → 健康报告 → 提交 → 部署 Cloudflare Pages
```

**探活口径**：以客户端真实请求为准（先 `?ac=videolist`，失败再裸请求）；**返回空 `list` 视为不可用**。
**抖动保护**：有历史成功记录的源，连续失败 3 次才从清单剔除；被剔除的源留在 `sources-pool.json` 里，恢复后自动回归。
**上游门禁**：少于 2 个上游成功贡献数据时直接失败；本轮所有上游写入走「临时文件 + 原子改名」，中途被杀不会留下截断/空文件。
**健康门禁**：可用源数低于「上次的 80%」或「60 个」时，本轮**不写文件、不部署**，CI 直接失败并自动开 issue。
**可观测**：`/health` 与 `meta.json` 带 `generatedAt`（可据此判断数据是新一轮还是旧快照）；下次日更起还会带上 `upstream_ok`（本轮成功贡献数据的上游数）。
**失败通知**：CI 失败会在这个仓库自动开（或评论）一个「🚨 定时构建失败」的 issue。

除主日更外还有三个独立定时任务：**阅读书源**每周日 02:00（`books-weekly.yml`，写 KV）、**直播源**每天 05:00（`live-weekly.yml`，产物进仓库并重新部署）、**洛雪聚合音源（路线 B）**每天 05:30（`lx-weekly.yml`，构建 `lx.js` 并自行部署整站，在线导入地址 `https://hy.663.de5.net/lx/lx.js`；详见 [lx/README.md](./lx/README.md)）。这三个都刻意不挂 `push` 触发——本仓库的 `paths` 过滤实测从不命中，且它们的上游下载量大，不该跟着每次提交跑。

## 部署备忘（踩过的坑）

- 线上部署在 **`7362bcc9…` 账号**的 Pages 项目 `lunatv-config-api`，自定义域 `hy.663.de5.net`。`663.de5.net` 的 NS 是 `fonzie/megan`，属于这个账号，另一个账号（`fb907fe0…`）看不到它。
- `hy` 必须是**橙云（proxied）CNAME**，指向 `lunatv-config-api-4mg.pages.dev`。
  **别做成灰云**：灰云会解析到 `172.66.x.x`（Cloudflare Pages 专用段），国内基本连不上，客户端会报「拉取配置失败」。橙云解析到 `104.21.x` / `172.67.x` 才是可用的。
- 数据（`jin18.json` 等）随 `_worker.js` 一起打进了 Pages 静态资产，worker 优先读同源文件，**不再依赖 `raw.githubusercontent.com`**；KV 只是兜底（TTL 6 小时）。
- `?url=` 代理已收紧为白名单（`proxy-allowlist.json`，由清单里的采集站主机自动生成），不再是公开开放代理。白名单采用 **fail-closed**：加载失败或为空时拒绝所有代理请求（503）而不是放行；转发前逐跳校验重定向目标（协议 + 每跳主机白名单，最多 3 跳），且只接受 GET/HEAD，其余方法返回 405。
- **本地直部署洛雪音源**：`bash deploy-lx.sh` 不依赖 GitHub Actions，直接从本机 token 部署整站（适合改完 `lx.js` 想立刻上线）。token 在 `/workspace/dsh-harness/.env` 的 `CLOUDFLARE_API_TOKEN`；注意该 `.env` 里的 `CLOUDFLARE_ACCOUNT_ID=fb907…` 是错的，脚本已硬编码正确的 `7362bcc9…`。加 `--rebuild` 可先跑逐源实测 + 重建再部署。部署前务必 `git pull`，否则会用旧的直播源 JSON 把线上回退（Pages 是整站替换）。

# 🌐 CORSAPI（API 代理 & JSON 订阅器）

这是一个基于 **Cloudflare Workers** 的中转代理 + JSON 配置前缀替换工具。

支持将 API 请求通过 Worker 转发，并自动为 JSON 配置中的 `api` 字段添加/替换前缀。

同时支持生成 **Base58 编码的订阅格式**，并提供**多种配置源选择**，方便在外部应用中快速使用。

---

<details>
  
<summary>✨ 功能特性</summary>
  
# 

### 1. 通用 API 代理

使用 `?url=` 参数转发任意 API 请求

**示例：**

```
https://<你的域名>/?url=https://ikunzyapi.com/api.php/provide/vod/
```

### 2. 多配置源支持

使用 `?source=` 参数选择不同的资源配置：

- **`source=jin18`** - 精简版（仅普通内容）
- **`source=jingjian`** - 精简+成人版
- **`source=full`** - 完整版（**默认**）

### 3. 统一的 format 参数

使用 `?format=` 参数控制输出格式

- **`format=0`** 或 **`format=raw`** - 原始 JSON
- **`format=1`** 或 **`format=proxy`** - 添加代理前缀的 JSON
- **`format=2`** 或 **`format=base58`** - 原始 JSON 的 Base58 编码
- **`format=3`** 或 **`format=proxy-base58`** - 代理前缀 JSON 的 Base58 编码

--- 

</details>

<details>
  
<summary>🚀 部署方法</summary>
  
#   

🌐 部署到 Cloudflare Workers

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com)。
2. 进入 Workers & Pages → 创建应用程序（Create Application） → Workers → 从 Hello World! 开始 → 项目命名 → 部署 → 编辑代码。
3. 将项目中的 _worker.js 文件内容复制到在线编辑器中。
4. 点击 保存并部署（Save and Deploy） 完成上线。
5. （可选）若项目使用 KV 存储：
- 存储和数据库 → Workers KV → Ceate instance  → 命名空间名称（KV Namespaces） 创建一个新的命名空间。
- 命名空间名称可自定义，例如：MyKVNamespace。
- 在 Worker设置 绑定 → 添加绑定 → KV命名空间 → 添加绑定 → 变量名为：CONFIG_KV → 创建的KV命名空间 → 添加绑定 。
6. 绑定自定义域名：打开 Worker 设置 → Triggers(域和路由) → 添加 → Custom Domains(自定义域名)，添加你的域名并保存。

📦 部署到 Cloudflare Pages

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com)。
2. 下载仓库中的 _worker.js 文件。
3. 在本地新建一个空文件夹（名称随意），将 _worker.js 放入其中。
4. 前往 Workers & Pages → 创建应用程序（Create Application） → Pages → 上传资产（开始使用） → 项目命名 → 创建项目 → 从计算机中选择 → 上传文件夹 → 选择新建的文件 → 部署站点（Deploy Site）。
5. （可选）如需使用 KV：
- 存储和数据库 → Workers KV → Ceate instance  → 命名空间名称（KV Namespaces） 创建一个KV命名空间。
- 新建命名空间（名称随意），绑定变量名为：CONFIG_KV。
- 部署完成后，前往 Pages 控制台 → 设置 → 绑定（Bindings） → 添加 → KV 命名空间  →  变量名为：CONFIG_KV → 选择创建的KV空间 → 保存。
- 保存后返回 “部署” 选项卡。
8. 点击 创建新部署（Create New Deployment），重新上传文件并点击 保存并部署 即可。

- 部署完成后，你就拥有了自己的 API 代理与订阅转换服务！

---   

</details>

<details>
<summary>🔗 使用示例</summary>
  
#  

假设你的 Worker 部署在：[`https://api.example.workers.dev`](https://api.example.workers.dev)

### 示例 1：代理任意 API

```
https://api.example.workers.dev/?url=https://ikunzyapi.com/api.php/provide/vod/
```

### 示例 2：获取原始 JSON 配置（精简+成人版）

```jsx
https://api.example.workers.dev/?format=0&source=jingjian
```

### 示例 3：获取代理前缀的 JSON 配置（精简+成人版）

```jsx
https://api.example.workers.dev/?format=1&source=jingjian
```

### 示例 4：获取原始 Base58 编码（精简+成人版）

```jsx
https://api.example.workers.dev/?format=2&source=jingjian
```

### 示例 5：获取代理前缀的 Base58 编码订阅（精简+成人版）

```jsx
https://api.example.workers.dev/?format=3&source=jingjian
```

### 示例 6：自定义代理前缀

```jsx
https://api.example.workers.dev/?format=1&source=full&prefix=https://my-proxy.com/?url=
```

---   
  
</details>

<details>
<summary>🛠️ 参数说明</summary>
  
# 
  
| 参数     | 说明             | 可选值                          | 示例         |        
| -------- | ---------------- | ------------------------------- | ------------ |
| `url`    | 代理任意 API 请求 | 任意有效 URL                     | `?url=https://...` |
| `format` | 配置模式         | `format=0 或 raw - 原始 JSON` <br> `format=1 或 proxy - 添加代理前缀` <br> `format=2 或 base58 - 原始 Base58` <br> `format=3 或 proxy-base58 - 代理 Base58` | `?format=0` |
| `source` | 配置源选择       | `source=jin18` - 精简版 <br> `source=jingjian` - 精简+成人 <br> `source=full` - 完整版） | `?source=jin18` |
| `prefix` | 自定义代理前缀   | 任意代理地址                      | `?prefix=https://.../?url=` |
| `errors&limit=10` | 查看错误日志 | `errors&limit=10`                 | `https://<你的域名>?errors&limit=10` |

---  

## 📦 配置源对比

| 配置源 | 包含成人内容 | 说明 |
| --- | --- | --- |
| **jin18** / **sfw** | ❌ 否 | 剔除成人源 |
| **jingjian** / **full** | ✅ 是 | 全量（含成人） |

> 实时源数不写死，见 `https://hy.663.de5.net/health` 或仓库里的 `meta.json`。

🧩 **前缀替换逻辑**  
- 若 JSON 中的 `api` 字段已包含旧前缀（`?url=`），系统会自动去除旧前缀并替换为新的代理前缀。  
- 可自定义代理路径，方便接入私有 API 或多 Worker 配置。
  
---   
  
</details>

<details>
<summary> 📋 完整订阅链接模板</summary>
  
# 

将 `\<你的域名\>` 替换为你的实际 Worker 地址：

### 干净版（jin18 / sfw，无 18+）

```jsx
# 原始 JSON
https://<你的域名>/?format=0&source=jin18

# 带代理前缀的 JSON
https://<你的域名>/?format=1&source=jin18

# 原始 Base58 编码
https://<你的域名>/?format=2&source=jin18

# 代理 Base58 编码（推荐用于订阅）
https://<你的域名>/?format=3&source=jin18
```

### 全量（jingjian / full，含 18+）

```jsx
# 原始 JSON
https://<你的域名>/?format=0&source=jingjian

# 带代理前缀的 JSON
https://<你的域名>/?format=1&source=jingjian

# 原始 Base58 编码
https://<你的域名>/?format=2&source=jingjian

# 代理 Base58 编码（推荐用于订阅）
https://<你的域名>/?format=3&source=jingjian
```

### 完整版（full，默认，等于全量）

```jsx
# 原始 JSON
https://<你的域名>/?format=0&source=full

# 带代理前缀的 JSON
https://<你的域名>/?format=1&source=full

# 原始 Base58 编码
https://<你的域名>/?format=2&source=full

# 代理 Base58 编码（推荐用于订阅）
https://<你的域名>/?format=3&source=full
```

---   

</details>

<details>
<summary>📌 注意事项</summary>
  
# 
  
- **Workers 免费额度**：每天 10 万次请求，适合轻量使用。超出后需升级付费套餐。
- **代理替换逻辑**：如果 JSON 中 `api` 字段已包含 `?url=` 前缀，会先去掉旧前缀，再加上新前缀。
- **Base58 输出**：适合直接作为订阅链接在支持该格式的客户端中使用。
- **配置源更新**：配置源来自 GitHub，内容会定期更新。Worker 会缓存 7200 秒（2小时）。
- **超时设置**：默认请求超时时间为 9 秒，超时后会返回错误信息。
- **CORS 支持**：已启用完整的 CORS 支持，可直接在前端应用中调用。

---   
  
</details>

<details>
<summary>🔧 高级配置</summary>
  
# 

### 修改配置源地址

在 `worker.js` 中找到 `JSON_SOURCES` 对象并修改：

```jsx
const JSON_SOURCES = {
  'jin18': 'https://raw.githubusercontent.com/your-repo/jin18.json',
  'jingjian': 'https://raw.githubusercontent.com/your-repo/jingjian.json',
  'full': 'https://raw.githubusercontent.com/your-repo/full.json'
}
```

### 修改超时时间

找到以下代码并修改超时毫秒数：

```jsx
const timeoutId = setTimeout(() => controller.abort(), 9000) // 与服务默认一致，可按需调整
```

### 添加访问日志

可以在代码中添加日志记录：

```jsx
console.log(`Request from: ${request.headers.get('cf-connecting-ip')}`)
```

</details>

---

## 🆕 更新内容

- 📄 **Luna-TV配置编辑器**：专业的 JSON 配置文件可视化编辑器。  
- 🔍 **自动检测API状态**：每 1 小时检测一次 API 可用性，并记录最近 100 次测试报告。  
- 🧩 **源名称前添加图标**：源名称前添加图标，方便区分。  
- 🌐 **被墙资源自动中转**：为受限 API 提供 CF Worker 中转能力。  
- 📄 **添加_comment参数**：为异常源添加_comment参数以方便维护,不影响正常使用!(2025.12.06)

---   

## 🧪 测试与示例

### ✅ 使用中转API测试
- 通过 CORSAPI 转发后，大幅提升视频源可用率。  
- 可“复活”原本无法访问的资源。  

### ⚙️ 精简版源更新
- 去除污染源与无搜索结果源（如 🎬虎牙、🔞丝袜、🔞色猫）。  
- 精简后共 **57 个可用源**，在中转代理下全部可访问。  
<details>
<summary>示例</summary>
<img width="1025" height="486" alt="61" src="https://github.com/user-attachments/assets/81c80108-7c03-4583-87ab-b7b57cdfd3bd" />
  
  
</details>

---   
  
# API 健康报告（每日自动检测API状态）

## API 状态（最近更新：2026-12-27 04:42 CST）

- 总源数：85
- 本次可用：83
- 本次失败：2
- 平均可用率：98.2%（最近 22 天）
- 平均延迟：363ms
- 检测关键词：斗罗大陆

> 完整逐源报告见 [report.md](./report.md)，历史数据见 [report-history.json](./report-history.json)。

<div style="font-size: 12px;">

<!-- API_TABLE_START -->
| 资源名称 | 状态 | 延迟 | 搜索 | 可用率 |
|---------|------|-----:|------|-------:|
| 金鹰资源采集网 | ✅ | 23ms | ✅ | 100.0% |
| TV-金鹰资源 | ✅ | 31ms | ✅ | 100.0% |
| 🔞jkun资源 | ✅ | 41ms | ✅ | 100.0% |
| TV-wujinapi无尽 | ✅ | 42ms | 不匹配 | 100.0% |
| 🔞155-资源 | ✅ | 47ms | ✅ | 100.0% |
| 🎬无尽影视 | ✅ | 50ms | 不匹配 | 100.0% |
| 🔞金鹰资源3 | ✅ | 73ms | ✅ | 100.0% |
| 🎬无尽资源 | ✅ | 76ms | 不匹配 | 100.0% |
| 🎬U酷影视 | ✅ | 80ms | ✅ | 100.0% |
| TV-U酷资源 | ✅ | 87ms | ✅ | 100.0% |
| TV-CK资源 | ✅ | 94ms | 无结果 | 100.0% |
| 🔞黄色仓库 | ✅ | 100ms | ✅ | 95.5% |
| 🎬无广1线 (非凡) | ✅ | 101ms | ✅ | 100.0% |
| 🎬索尼资源 | ✅ | 102ms | ❌ | 100.0% |
| 🎬光速资源 | ✅ | 104ms | ✅ | 100.0% |
<!-- API_TABLE_END -->

---

# 免责声明

> **在使用本仓库前，请务必仔细阅读本声明。**
> 任何以任何形式访问、使用、复制、修改或分发本仓库内容的行为，均视为已阅读并同意本免责声明的全部条款。

---

## 一、定义与范围

* **本仓库**：指本 GitHub 仓库及其直接或间接相关的其他仓库。
* **维护者**：指本仓库的管理员、维护者及任何参与内容整理与分享的人员。
* **仓库内容**：指本仓库中提供的全部配置文件、源定义、代码片段、文档说明及引用的外部资源信息。

---

## 二、仓库用途说明（LunaTV 源配置）

1. 本仓库主要提供 **LunaTV 等相关项目的源配置、订阅定义或配置示例**，内容均整理自互联网公开信息。
2. 本仓库内容 **仅用于学习、测试与技术研究目的**，包括但不限于配置格式研究、源聚合方式分析及客户端兼容性测试。
3. **本仓库不存储、不托管、不分发任何音视频文件、媒体流或受版权保护的内容**，亦不提供任何形式的媒体服务。
4. 除非另有明确书面声明，本仓库 **不授予任何商业使用许可**。
5. 严禁将本仓库内容用于任何违反法律法规、版权规则或所在司法辖区政策的用途。

---

## 三、无任何担保声明

本仓库及其内容均以 **“现状（AS IS）”** 方式提供，维护者不作出任何形式的明示或暗示担保，包括但不限于：

* 合法性
* 准确性
* 完整性
* 可用性
* 适用于特定目的

使用本仓库内容所产生的一切风险均由使用者自行承担。

---

## 四、责任限制

1. 因使用、误用、修改或分发本仓库内容而导致的任何直接或间接损失，包括但不限于数据丢失、系统故障、服务中断、法律风险等，维护者概不负责。
2. 用户在使用本仓库内容过程中，如违反其所在国家或地区的法律法规，所产生的一切法律责任均由用户自行承担，与本仓库及维护者无关。

---

## 五、第三方软件与项目声明

1. MoonTV、LunaTV 及任何在本仓库中提及的第三方软件、硬件、服务或项目，均 **与本仓库不存在任何隶属、合作、授权或背书关系**。
2. 本仓库不对任何第三方软件或服务的功能、合法性或可用性作出保证。
3. 因使用第三方软件或服务所产生的一切后果，均由使用者自行承担。

---

## 六、转载与分发限制

1. 未经维护者明确授权，**禁止以任何形式在其他平台、网站、公众号、自媒体或镜像站点转载、发布或再分发本仓库内容**。
2. 允许在 GitHub 平台内出于学习和研究目的进行 fork，但须保留本免责声明且不得改变仓库性质或用途。
3. 通过正常开发工具获取的域名、地址或配置信息，且未涉及逆向工程或网络攻击行为的，不构成对计算机系统的非法侵入。

---

## 七、知识产权与侵权处理

1. 若任何单位或个人认为本仓库内容可能侵犯其合法权益，请及时联系维护者，并提供有效的身份证明及权属证明材料。
2. 在核实相关材料后，维护者将依法依规尽快删除或处理相关内容。

---

## 八、使用期限与删除建议

1. 本仓库内容仅供 **临时学习与研究参考**。
2. 任何关于使用时限（如 24 小时）的表述，均属于风险提示性质，并非强制性法律义务（法律另有规定的除外）。
3. 建议用户在完成学习或研究后，及时删除本仓库内容的本地副本。
4. 如对相关功能存在长期或生产环境需求，请自行独立开发实现。

---

## 九、司法辖区提示

1. 本仓库内容 **不建议在中国大陆地区使用**，尤其是在相关应用或配置可能违反当地法律法规的情形下。
2. 用户应自行评估并承担因使用本仓库内容所带来的合规与法律风险。

---

## 十、免责声明的修改与接受

1. 维护者保留在不另行通知的情况下，随时修改或补充本免责声明的权利。
2. 任何对本仓库内容的访问、使用、复制、修改或分发行为，均视为已充分阅读并接受本免责声明的全部内容。

**若您不同意本免责声明中的任何条款，请立即停止使用并删除本仓库的全部内容。**

---

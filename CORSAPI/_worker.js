// CORSAPI/_worker.js —— 配置订阅 API（Cloudflare Pages Functions / Workers 两用）
//
// 与旧版的差别：
//  1. 数据优先读**同源静态资产**（部署时随 _worker.js 一起上传），不再默认回源 GitHub
//  2. KV TTL 10 分钟 → 6 小时（数据每天只变一次）
//  3. /health 返回真实元数据（源数、生成时间），不再只有一个 "OK"
//  4. ?url= 从开放代理收紧为**白名单**（proxy-allowlist.json 内的主机），且只允许 GET/HEAD
//  5. 短路径别名统一：/sfw /jin18 → 无 18+；/jingjian /full → 全量含 18+
//  6. base58Encode 处理前导零字节与空串
export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env || {})
    } catch (err) {
      return errorResponse(err && err.message ? err.message : 'Internal Error', {}, 500)
    }
  },
}

// 对外的正式入口域名（订阅地址与直播地址都按这个写）
const LIVE_BASE = 'https://hy.663.de5.net'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
}

const EXCLUDE_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'set-cookie', 'set-cookie2',
])

// 源名 → 静态文件名
const DATA_FILES = {
  jin18: 'jin18.json',
  jingjian: 'jingjian.json',
  full: 'LunaTV-config.json',
}

// 别名：/sfw 与 /jin18 等价（无 18+），/all 与 /full 等价
const ALIASES = {
  sfw: 'jin18',
  jin18: 'jin18',
  jingjian: 'jingjian',
  full: 'full',
  all: 'full',
}

// 拼写容错：客户端里手打地址少一个字母太常见了，别让人对着 404 发懵
const ALIAS_FIXES = {
  swf: 'sfw', saf: 'sfw', sef: 'sfw', sf: 'sfw', sw: 'sfw',
  jing: 'jingjian', jingjing: 'jingjian', jingjianx: 'jingjian', jingjiann: 'jingjian',
  jin: 'jin18', jin8: 'jin18', jin1: 'jin18', jin188: 'jin18',
  fll: 'full', ful: 'full', fu: 'full',
  al: 'all', aal: 'all', alll: 'all',
}

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

function resolveAlias(name) {
  if (!name) return null
  if (ALIASES[name]) return { canonical: name, source: ALIASES[name], exact: true }
  if (ALIAS_FIXES[name]) return { canonical: ALIAS_FIXES[name], source: ALIASES[ALIAS_FIXES[name]], exact: false }
  if (name.length >= 3 && name.length <= 12) {
    let best = null, bestD = 2
    for (const k of Object.keys(ALIASES)) {
      const d = editDistance(name, k)
      if (d < bestD) { bestD = d; best = k }
    }
    if (best && bestD <= 1) return { canonical: best, source: ALIASES[best], exact: false }
  }
  return null
}

const RAW_BASE = 'https://raw.githubusercontent.com/tel9980/LunaTV-config/refs/heads/main/'
const KV_TTL = 21600 // 6 小时

const FORMAT_CONFIG = {
  '0': { proxy: false, base58: false },
  raw: { proxy: false, base58: false },
  '1': { proxy: true, base58: false },
  proxy: { proxy: true, base58: false },
  '2': { proxy: false, base58: true },
  base58: { proxy: false, base58: true },
  '3': { proxy: true, base58: true },
  'proxy-base58': { proxy: true, base58: true },
}

// ---------- base58 ----------
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58Encode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj))
  if (bytes.length === 0) return ''
  let intVal = 0n
  for (const b of bytes) intVal = (intVal << 8n) + BigInt(b)
  let result = ''
  while (intVal > 0n) {
    result = BASE58_ALPHABET[Number(intVal % 58n)] + result
    intVal = intVal / 58n
  }
  // 前导零字节 → '1'
  for (const b of bytes) {
    if (b !== 0) break
    result = BASE58_ALPHABET[0] + result
  }
  return result
}

// ---------- api 字段前缀替换 ----------
function addOrReplacePrefix(obj, newPrefix) {
  if (typeof obj !== 'object' || obj === null) return obj
  if (Array.isArray(obj)) return obj.map((item) => addOrReplacePrefix(item, newPrefix))
  const out = {}
  for (const key in obj) {
    if (key === 'api' && typeof obj[key] === 'string') {
      let apiUrl = obj[key]
      const idx = apiUrl.indexOf('?url=')
      if (idx !== -1) apiUrl = apiUrl.slice(idx + 5)
      if (!apiUrl.startsWith(newPrefix)) apiUrl = newPrefix + apiUrl
      out[key] = apiUrl
    } else {
      out[key] = addOrReplacePrefix(obj[key], newPrefix)
    }
  }
  return out
}

// ---------- 静态资产 ----------
async function asset(env, name) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return null
  try {
    const res = await env.ASSETS.fetch(new Request('https://assets.internal/' + name))
    if (!res.ok) return null
    return res
  } catch (e) {
    return null
  }
}

async function assetJSON(env, name) {
  const res = await asset(env, name)
  if (!res) return null
  try {
    return await res.json()
  } catch (e) {
    return null
  }
}

// ---------- 数据加载：静态资产 → KV → GitHub raw ----------
async function loadData(source, env) {
  const file = DATA_FILES[source] || DATA_FILES.full

  const local = await assetJSON(env, file)
  if (local && local.api_site) return { data: local, origin: 'assets' }

  const KVNS = env.KV
  if (KVNS && typeof KVNS.get === 'function') {
    const key = 'CACHE_' + file
    const cached = await KVNS.get(key)
    if (cached) {
      try {
        return { data: JSON.parse(cached), origin: 'kv' }
      } catch (e) {
        await KVNS.delete(key)
      }
    }
    const res = await fetch(RAW_BASE + file, { cf: { cacheTtl: 300 } })
    if (!res.ok) throw new Error('Fetch failed: ' + res.status)
    const data = await res.json()
    await KVNS.put(key, JSON.stringify(data), { expirationTtl: KV_TTL })
    return { data, origin: 'github' }
  }

  const res = await fetch(RAW_BASE + file, { cf: { cacheTtl: 300 } })
  if (!res.ok) throw new Error('Fetch failed: ' + res.status)
  return { data: await res.json(), origin: 'github' }
}

// ---------- 代理白名单（模块内缓存） ----------
let allowCache = { at: 0, hosts: null }
async function allowedHosts(env) {
  if (allowCache.hosts && Date.now() - allowCache.at < 600000) return allowCache.hosts
  const j = await assetJSON(env, 'proxy-allowlist.json')
  // P0-1：白名单加载失败/为空必须 fail-closed。
  // 旧代码返回空 Set，下面 `hosts.size &&` 会跳过校验，等于开放代理 + SSRF。
  const list = Array.isArray(j && j.hosts)
    ? j.hosts.map(x => String(x).toLowerCase().trim()).filter(Boolean)
    : []
  if (!list.length) throw new Error('proxy allowlist unavailable')
  const hosts = new Set(list)
  allowCache = { at: Date.now(), hosts }
  return hosts
}
function hostAllowed(host, hosts) {
  // P1-1：只接受域名形态（禁止 IP/裸端口/空），并统一去尾点后比较。
  let h = String(host || '').toLowerCase().replace(/\.$/, '')
  if (!h) return false
  // 带端口时只放行 80/443，杜绝代理打到本地高端口服务
  const pm = h.match(/:(\d+)$/)
  if (pm && !['80', '443'].includes(pm[1])) return false
  if (pm) h = h.slice(0, -pm[0].length)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false // IPv4 字面量一律拒
  if (hosts.has(h)) return true
  for (const x of hosts) {
    if (h === x || h.endsWith('.' + x)) return true
  }
  return false
}

// P0-2：跟随重定向时逐跳校验，防止 302 到 169.254.169.254 / 127.0.0.1 绕过白名单。
const MAX_REDIRECTS = 3
function assertSafeTarget(target, hosts) {
  if (!hostAllowed(target.hostname, hosts)) {
    return errorResponse('Host not in allowlist', {
      host: target.hostname,
      hint: '本服务只代理清单内已知采集站的接口，不再提供通用开放代理',
    }, 403)
  }
  return null
}

// ---------- 主入口 ----------
async function handleRequest(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS })
  // P1-7：顶层统一方法门禁。除代理（GET/HEAD）与 OPTIONS 外，所有路由只接受 GET/HEAD，
  // 避免 POST/PUT/DELETE 落到订阅/静态路由造成意外写入面。
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, {
      status: 405,
      headers: { ...CORS_HEADERS, Allow: 'GET, HEAD, OPTIONS' },
    })
  }

  const reqUrl = new URL(request.url)
  const pathname = reqUrl.pathname
  // P1-3：URL 只用 searchParams 的标准解析结果，不再用正则二次 decodeURIComponent，
  // 避免「校验用 A、fetch 用 B」的双重编码绕过。
  const targetUrlParam = reqUrl.searchParams.get('url')
  const formatParam = reqUrl.searchParams.get('format')
  const prefixParam = reqUrl.searchParams.get('prefix')
  const sourceParam = reqUrl.searchParams.get('source')
  const origin = reqUrl.origin
  const defaultPrefix = origin + '/?url='

  // 阅读（Legado）书源：/books/sfw /books/full，可用 ?download=1 触发下载
  const booksHit = pathname.match(/^\/books\/([a-z]+)(?:\.(json|txt))?\/?$/i)
  if (booksHit) return handleBooks(request, booksHit, env)

  // 直播源（IPTV）：/live.m3u /live.txt /live-meta.json
  const liveHit = pathname.match(/^\/live(?:-meta)?\.(m3u8?|txt|json)\/?$/i)
  if (liveHit) return handleLive(request, liveHit, env)

  // 洛雪聚合音源（路线 B）：/lx/lx.js —— 必须在短别名之前拦截，否则 lx.js 会被当别名吞掉
  if (pathname === '/lx/lx.js' || pathname === '/lx.js') {
    const assetRes = await asset(env, 'lx.js')
    if (assetRes) {
      // P1-4：Pages 静态层会覆盖 max-age（实测 14400）。这里改成 no-cache +
      // 透传 ETag/Last-Modified，让浏览器每次 revalidate、更新可即时生效。
      const headers = new Headers()
      for (const k of ['etag', 'last-modified']) {
        const v = assetRes.headers.get(k)
        if (v) headers.set(k, v)
      }
      headers.set('Content-Type', 'application/javascript; charset=utf-8')
      headers.set('Cache-Control', 'public, max-age=0, must-revalidate')
      for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v)
      return new Response(assetRes.body, {
        status: 200,
        headers,
      })
    }
    return errorResponse('lx.js not deployed', { hint: '把 dist/lx.js 放到 Pages 静态目录' }, 404)
  }

  if (pathname === '/health' || pathname === '/healthz') return handleHealth(env)

  if (targetUrlParam) return handleProxy(request, targetUrlParam, origin, env)

  if (formatParam !== null) {
    return handleFormat(formatParam, sourceParam, prefixParam, defaultPrefix, env)
  }

  // 短路径别名：/sfw /jin18 /jingjian /full /all，可加 .txt（base58）或 .json（明文）
  // 少打/多打一个字母也会被纠正（X-Alias-From 头里注明原始写法）
  const short = pathname.replace(/^\/+|\/+$/g, '').toLowerCase().match(/^([a-z0-9_-]{2,12})(?:\.(txt|json))?$/)
  if (short) {
    const hit = resolveAlias(short[1])
    if (hit) {
      const asJson = short[2] === 'json'
      const res = await handleFormat(asJson ? '0' : '2', hit.source, prefixParam, defaultPrefix, env)
      if (hit.exact) return res
      const headers = new Headers(res.headers)
      headers.set('X-Alias-From', short[1])
      headers.set('X-Alias-To', hit.canonical)
      return new Response(res.body, { status: res.status, headers })
    }
  }

  // 直接要静态文件（浏览器/客户端调试用）
  const direct = pathname.replace(/^\/+/, '')
  if (/^(meta|proxy-allowlist)\.json$/.test(direct)) {
    const res = await asset(env, direct)
    if (res) return new Response(res.body, { status: 200, headers: { 'Content-Type': 'application/json;charset=UTF-8', ...CORS_HEADERS } })
  }

  if (pathname === '/') return handleHomePage(origin, env, defaultPrefix)

  // 其它路径优先当作静态资产（如 README 截图），否则 404
  const fallback = await asset(env, direct)
  // P1-6：静态资产回退也要带 CORS/缓存头，不能裸奔原始 Response
  if (fallback) {
    return new Response(fallback.body, {
      status: fallback.status,
      headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300' },
    })
  }
  return errorResponse('Not Found', { path: pathname }, 404)
}

// ---------- /health ----------
// ---------- 阅读书源（Legado） ----------
// 数据放 KV：干净版 9.6MB / 全量 11.7MB，塞进 Pages 静态资产会让每次部署几十 MB
const BOOKS_KEYS = { sfw: 'books:sfw', full: 'books:full', meta: 'books:meta' }
const BOOKS_ALIASES = {
  sfw: 'sfw', clean: 'sfw', jin18: 'sfw', safe: 'sfw',
  full: 'full', all: 'full', jingjian: 'full',
  meta: 'meta', info: 'meta',
}

// 书源从 KV 读明文，压缩交给 Cloudflare 边缘做。
//
// 曾经这里吐 KV 里预压缩的 `${key}:gz` 并自己打 Content-Encoding: gzip，
// 结果出了个很难查的坑：边缘对 Vary/缓存的响应会按「眼端」的 Accept-Encoding
// 重写编码，identity 客户端拿到的是「gzip 字节但 Content-Encoding 被摘掉」——
// 阅读（Legado）的 OkHttp 于是不解压，Gson 直接吃二进制，报
// 「Expected BEGIN_ARRAY but was STRING at line 1 column 1 path $」。
// /health 和 /jin18.json 一直正常，正是因为它们回明文、压缩由边缘按需做。
// 所以这里统一回明文，让边缘去协商 gzip/br，别再手工插手。
async function loadBooks(kind, env) {
  const key = BOOKS_KEYS[kind]
  if (!key) return null
  const KVNS = env.KV
  if (!KVNS || typeof KVNS.get !== 'function') return null

  const raw = await KVNS.get(key)
  if (!raw) return null
  return { body: raw }
}

// 书源是 9.6MB 量级，即使预压缩成 1.9MB，每次仍要从 KV 拉一遍（约 1–3 秒）。
// 用 CF Cache API 在边缘留一份，把「KV 读」变成「近乎零成本命中」。
// 缓存键显式区分 gzip / 明文两版，别指望 Vary 在缓存层被正确处理。
async function serveBooksCached(request, cacheKeyUrl, buildResponse) {
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null
  if (!cache) return buildResponse()

  const key = new Request(cacheKeyUrl, { method: 'GET' })
  try {
    const hitResp = await cache.match(key)
    if (hitResp) {
      const r = new Response(hitResp.body, hitResp)
      r.headers.set('X-Books-Cache', 'HIT')
      return r
    }
  } catch (e) {}

  const resp = await buildResponse()
  if (resp && resp.status === 200) {
    try {
      // 响应体只能被消费一次，克隆一份塞进缓存
      await cache.put(key, resp.clone())
      resp.headers.set('X-Books-Cache', 'MISS')
    } catch (e) {}
  }
  return resp
}

async function handleBooks(request, hit, env) {
  const want = BOOKS_ALIASES[String(hit[1] || '').toLowerCase()]
  if (!want) {
    return errorResponse('Unknown book pack', {
      got: hit[1],
      available: ['sfw', 'full', 'meta'],
      hint: 'sfw = 无 18+；full = 全量含 18+；meta = 计数与上游状态',
    }, 404)
  }

  // 缓存键要把影响响应体的维度都带上，否则 ?download=1 会拿到没
  // Content-Disposition 的缓存版本，.txt 也会拿到 application/json 的版本。
  // 编码不再进缓存键：响应体统一是明文，gzip/br 由边缘按 Accept-Encoding 协商。
  const reqUrl = new URL(request.url)
  const download = reqUrl.searchParams.get('download') === '1'
  const asJson = hit[2] !== 'txt'
  const cacheKeyUrl =
    `${reqUrl.origin}/__books_cache/${want}` +
    `${asJson ? '' : '.txt'}${download ? '.dl' : ''}`
  return serveBooksCached(request, cacheKeyUrl, async () => {
  const pack = await loadBooks(want, env)
  if (!pack) {
    return errorResponse('Book pack not ready', {
      pack: want,
      hint: '每周日 02:00 自动从上游聚合；也可在仓库手动跑 aggregate_books.js',
    }, 503)
  }

  const filename = `legado-books-${want}.json`

  const headers = {
    'Content-Type': asJson ? 'application/json;charset=UTF-8' : 'text/plain;charset=UTF-8',
    // 书源一周才变一次，缓存给足
    'Cache-Control': 'public, max-age=3600, s-maxage=86400',
    'X-Books-Pack': want,
    'Vary': 'Accept-Encoding',
    ...CORS_HEADERS,
  }
  if (download) headers['Content-Disposition'] = `attachment; filename="${filename}"`
  return new Response(request.method === 'HEAD' ? null : pack.body, { status: 200, headers })
  })
}

// ---------- 直播源（IPTV） ----------
// 产物小（m3u 约 420KB / txt 175KB），直接随 Pages 打包成静态资产，不走 KV。
// 上游失效快，聚合脚本每天更新；门禁挡住上游集体异常，避免把好列表冲掉。
async function handleLive(request, hit, env) {
  const ext = String(hit[1] || '').toLowerCase()
  const isMeta = /\/live-meta\./i.test(new URL(request.url).pathname)
  const name = isMeta ? 'live-meta.json' : ext === 'txt' ? 'live.txt' : 'live.m3u'

  const res = await asset(env, name)
  if (!res) {
    return errorResponse('Live playlist not ready', {
      want: name,
      hint: '仓库里跑 node aggregate_live.js 生成后随 Pages 一起部署',
    }, 503)
  }

  // 复用静态资产的 ETag/Last-Modified，让 304 重新校验生效（与 /lx/lx.js 一致）
  const headers = new Headers()
  for (const k of ['etag', 'last-modified']) {
    const v = res.headers.get(k)
    if (v) headers.set(k, v)
  }
  headers.set(
    'Content-Type',
    isMeta
      ? 'application/json;charset=UTF-8'
      : ext === 'txt'
        ? 'text/plain;charset=UTF-8'
        : 'audio/x-mpegurl;charset=UTF-8'
  )
  // 播放器每次起播都会拉一遍，日更列表 10 分钟客户端新鲜度 / 12 小时边缘缓存足够
  headers.set('Cache-Control', 'public, max-age=600, s-maxage=43200')
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v)
  if (name === 'live.m3u' || name === 'live.txt') {
    headers.set('Content-Disposition', `inline; filename="${name}"`)
  }
  return new Response(request.method === 'HEAD' ? null : res.body, { status: 200, headers })
}

async function handleHealth(env) {
  let meta = await assetJSON(env, 'meta.json')
  if (!meta) {
    const { data, origin } = await loadData('jingjian', env).catch(() => ({ data: null, origin: 'none' }))
    meta = {
      generatedAt: null,
      counts: data ? { jingjian: Object.keys(data.api_site || {}).length } : {},
      dataOrigin: origin,
    }
  }
  // 书源规模单独报，别和短剧清单的 counts 混在一起
  let books = null
  try {
    const bm = env.KV && typeof env.KV.get === 'function' ? await env.KV.get('books:meta') : null
    if (bm) {
      const parsed = JSON.parse(bm)
      books = { counts: parsed.counts, generatedAtCST: parsed.generatedAtCST || null }
    }
  } catch (e) {
    books = { error: 'books:meta 读取失败' }
  }

  // 直播源产物随 Pages 打包，meta 直接读静态资产，不占 KV
  let live = null
  try {
    const lm = await assetJSON(env, 'live-meta.json')
    if (lm) live = { counts: lm.counts, groups: (lm.groups || []).length, generatedAtCST: lm.generatedAtCST || null }
  } catch (e) {
    live = { error: 'live-meta.json 读取失败' }
  }

  const body = {
    ok: true,
    service: 'lunatv-config-api',
    ...meta,
    books,
    live,
    checkedAt: new Date().toISOString(),
  }
  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  })
}

// ---------- 代理（白名单） ----------
async function handleProxy(request, targetUrlParam, origin, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse('Method not allowed for proxy', { method: request.method }, 405)
  }
  if (targetUrlParam.startsWith(origin)) return errorResponse('Loop detected', { url: targetUrlParam }, 400)
  if (!/^https?:\/\//i.test(targetUrlParam)) return errorResponse('Invalid target URL', { url: targetUrlParam }, 400)

  // P1-3：全链路统一用 searchParams 解析出的 targetUrlParam（已解码一次），
  // 删掉旧的正则 + 二次 decodeURIComponent——那会让校验对象与 fetch 对象不一致。
  const full = targetUrlParam
  let target
  try {
    target = new URL(full)
  } catch (e) {
    return errorResponse('Invalid URL', { url: full }, 400)
  }

  let hosts
  try {
    hosts = await allowedHosts(env)
  } catch (err) {
    // fail-closed：白名单本身不可信时，拒绝所有代理请求而不是放行
    return errorResponse('Allowlist unavailable', { message: err.message }, 503)
  }

  let denied = assertSafeTarget(target, hosts)
  if (denied) return denied

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 9000)
  let cur = target
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(cur.toString(), {
        method: request.method,
        headers: { 'User-Agent': 'lunatv-config-api/2.0', Accept: '*/*' },
        signal: controller.signal,
        redirect: 'manual',
      })

      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('Location') : null
      if (!loc) {
        const headers = new Headers()
        for (const [k, v] of res.headers) if (!EXCLUDE_HEADERS.has(k.toLowerCase())) headers.set(k, v)
        for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v) // CORS 头最后写回
        return new Response(res.body, { status: res.status, headers })
      }

      if (hop === MAX_REDIRECTS) {
        return errorResponse('Too many redirects', { url: cur.toString() }, 502)
      }
      let next
      try {
        next = new URL(loc, cur)
      } catch (e) {
        return errorResponse('Invalid redirect', { location: loc }, 502)
      }
      if (!/^https?:$/.test(next.protocol)) {
        return errorResponse('Redirect protocol not allowed', { protocol: next.protocol }, 403)
      }
      denied = assertSafeTarget(next, hosts) // 每一跳都重新过白名单
      if (denied) return denied
      cur = next
    }
  } catch (err) {
    return errorResponse('Proxy Error', { message: err.message || '代理请求失败', target: full }, 502)
  } finally {
    clearTimeout(timer)
  }
  return errorResponse('Too many redirects', { url: cur.toString() }, 502)
}

// ---------- 订阅输出 ----------
async function handleFormat(formatParam, sourceParam, prefixParam, defaultPrefix, env) {
  const config = FORMAT_CONFIG[String(formatParam)]
  if (!config) return errorResponse('Invalid format parameter', { format: formatParam, valid: Object.keys(FORMAT_CONFIG) }, 400)

  const source = ALIASES[String(sourceParam || '').toLowerCase()] || 'full'
  let loaded
  try {
    loaded = await loadData(source, env)
  } catch (err) {
    return errorResponse('Data unavailable', { source, message: err.message }, 502)
  }

  const data = config.proxy ? addOrReplacePrefix(loaded.data, prefixParam || defaultPrefix) : loaded.data

  // 直播源注入：MoonTVPlus 认得配置顶层的 lives 块，塞进去客户端就能内建直播。
  // 必须放在 Base58 编码之前——编码后再改字节是不可能的。
  // 注入失败（live-meta.json 还没生成）就原样返回，不能让配置本身挂掉。
  await injectLives(data, env)

  const cacheHeaders = { 'Cache-Control': 'public, max-age=300, s-maxage=1800', 'X-Data-Origin': loaded.origin }

  if (config.base58) {
    return new Response(base58Encode(data), {
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...cacheHeaders, ...CORS_HEADERS },
    })
  }
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json;charset=UTF-8', ...cacheHeaders, ...CORS_HEADERS },
  })
}

// ---------- 直播源注入 ----------
// MoonTVPlus 的 config.ts 会读顶层 lives: { key: { name, url, ua?, epg? } }，
// 由 livesFromFile 逐条塞进 LiveConfig。地址这里给绝对地址，客户端不需要再拼。
async function injectLives(data, env) {
  if (!data || typeof data !== 'object') return data
  const meta = await assetJSON(env, 'live-meta.json')
  if (!meta || !meta.counts || !meta.counts.channels) return data

  // data 里没有 origin 信息，给相对路径客户端解析不了，所以写死对外正式域名。
  const base = LIVE_BASE
  // EPG 由聚合脚本从 #EXTM3U 的 x-tvg-url 写入 live-meta.json；客户端据此拉节目单
  const epg = meta.epg || ''
  data.lives = {
    ...(data.lives && typeof data.lives === 'object' ? data.lives : {}),
    live: {
      name: `IPTV 直播（${meta.counts.channels} 台）`,
      url: `${base}/live.m3u`,
      ua: 'AptvPlayer/1.4.10',
      epg,
    },
    live_txt: {
      name: `IPTV 直播 TXT（${meta.counts.channels} 台）`,
      url: `${base}/live.txt`,
      ua: 'AptvPlayer/1.4.10',
      epg,
    },
  }
  return data
}

// ---------- 首页 ----------
async function handleHomePage(origin, env, defaultPrefix) {
  const meta = (await assetJSON(env, 'meta.json')) || {}
  const c = meta.counts || {}
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LunaTV 配置订阅 API</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.7;color:#222}
h1{font-size:24px}h2{font-size:17px;margin-top:28px;border-left:4px solid #4c8bf5;padding-left:10px}
code{background:#f2f4f7;padding:2px 6px;border-radius:4px;font-size:13px;word-break:break-all}
pre{background:#f2f4f7;padding:12px;border-radius:6px;overflow-x:auto}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}
td,th{border:1px solid #e3e6ea;padding:8px;text-align:left}
th{background:#f7f8fa}
.note{background:#fff8e6;border-left:4px solid #f0b429;padding:10px 14px;margin:16px 0;font-size:13px}
</style></head><body>
<h1>LunaTV 配置订阅 API</h1>
<p>源数：干净版 <b>${c.jin18 ?? '-'}</b> ｜ 全量 <b>${c.jingjian ?? '-'}</b> ｜ 生成时间：${meta.generatedAtCST || '-'}</p>

<h2>订阅地址（贴进「配置订阅」框）</h2>
<table>
<tr><th>用途</th><th>地址</th></tr>
<tr><td><b>干净版（无 18+，推荐）</b></td><td><code>${origin}/sfw</code></td></tr>
<tr><td>全量（含 18+）</td><td><code>${origin}/full</code></td></tr>
<tr><td>明文 JSON（调试）</td><td><code>${origin}/sfw.json</code></td></tr>
</table>

<h2>参数</h2>
<table>
<tr><th>参数</th><th>取值</th></tr>
<tr><td>format</td><td><code>0</code>/<code>raw</code> 明文 JSON ｜ <code>1</code>/<code>proxy</code> 加代理前缀 ｜ <code>2</code>/<code>base58</code> Base58（默认） ｜ <code>3</code>/<code>proxy-base58</code> 两者都做</td></tr>
<tr><td>source</td><td><code>jin18</code>/<code>sfw</code> 无 18+（${c.jin18 ?? '-'} 源） ｜ <code>jingjian</code> 全量（${c.jingjian ?? '-'} 源） ｜ <code>full</code> 全量（默认）</td></tr>
<tr><td>prefix</td><td>自定义代理前缀，仅 format=1/3 生效</td></tr>
</table>

<h2>直播源（IPTV）</h2>
<table>
<tr><th>用途</th><th>地址</th></tr>
<tr><td><b>播放器 / TVBox</b></td><td><code>${origin}/live.m3u</code></td></tr>
<tr><td>TVBox 直播 txt</td><td><code>${origin}/live.txt</code></td></tr>
<tr><td>计数与上游状态</td><td><code>${origin}/live-meta.json</code></td></tr>
</table>
<p style="font-size:13px">每周日、周三 03:00（北京）自动从公开 IPTV 上游合并，按频道名去重、每个频道只留一条最优地址。</p>

<h2>阅读书源（Legado）</h2>
<table>
<tr><th>用途</th><th>地址</th></tr>
<tr><td><b>干净版（无 18+）</b></td><td><code>${origin}/books/sfw</code></td></tr>
<tr><td>全量</td><td><code>${origin}/books/full</code></td></tr>
</table>

<h2>洛雪音乐音源（聚合）</h2>
<p style="font-size:13px">
在线导入地址：<code>${origin}/lx/lx.js</code>。把该地址粘贴到洛雪音乐「设置 → 音源管理 → 自定义源 → 在线导入」。
</p>
<p style="font-size:13px">
本源仅做技术聚合与转发，不托管、不解码、不缓存任何音频内容；源脚本来自公开项目，
可用性与版权由上游及最终使用者自行负责。请勿用于商业用途，并遵守洛雪协议（24 小时内清除版权数据）。
</p>

<h2>其它</h2>
<ul>
<li><code>${origin}/health</code>：源数、生成时间、数据来源</li>
<li><code>${origin}/meta.json</code>：元数据</li>
<li><code>?url=</code>：仅代理清单内的采集站主机（白名单），不再提供通用开放代理</li>
</ul>

<div class="note">
18+ 内容按显式清单剔除，清单维护在仓库的 <code>adult.json</code>。<br>
干净版与全量版差异 = 成人源数量。如果你发现干净版里有明显不该出现的源，去仓库开 issue。
</div>
</body></html>`
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS } })
}

function errorResponse(error, data = {}, status = 400) {
  return new Response(JSON.stringify({ error, ...data }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  })
}

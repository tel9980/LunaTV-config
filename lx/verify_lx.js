#!/usr/bin/env node
/**
 * verify_lx.js —— 路线 B 健康门禁。
 *
 * 在假 globalThis 里加载构建产物 dist/lx.js：
 *   [硬门禁] 1. 产物无 eval/new Function（洛雪 CSP = default-src 'none'）
 *   [硬门禁] 2. 至少 min-platforms 个平台成功 init 并注册了 musicUrl handler
 *   [软诊断] 3. --probe：用固定测试曲真调 musicUrl，打印直链结果（不作为发布阻断）
 *
 * 说明：可播放直链依赖各平台有效歌曲 id 与上游 API 稳定性，做 CI 硬门禁会误杀，
 *       故放在 --probe 里只作诊断。真正的逐曲试听由引擎运行时的 probeUrl 完成。
 *
 * 用法：node verify_lx.js [产物路径] [--min-platforms N] [--probe]
 *   退出码 0=硬门禁通过，1=硬门禁失败。
 */
'use strict'

const fs = require('fs')
const vm = require('vm')
const path = require('path')
const https = require('https')

const argv = process.argv.slice(2)
const target = argv.find((a) => !a.startsWith('--')) || path.join(__dirname, 'dist', 'lx.js')
const val = (name, def) => {
  const i = argv.indexOf('--' + name)
  return i < 0 ? def : argv[i + 1]
}
const minPlatforms = Number(val('min-platforms', 1))
const probe = argv.includes('--probe')

const code = fs.readFileSync(target, 'utf8')

// ---- 硬门禁 1：CSP 静态检查 -------------------------------------------------
if (/\beval\s*\(/.test(code) || /\bnew\s+Function\s*\(/.test(code)) {
  console.error('FAIL: 产物包含 eval/new Function，洛雪 CSP 会拦截')
  process.exit(1)
}
console.log('[硬门禁] CSP 静态检查: PASS（无 eval / new Function）')

// 固定测试曲（软诊断用）。info 结构与洛雪真实调用一致：{ type, musicInfo }。
// 这些 id 仅用于链路诊断，有效性随平台变化，故不阻断发布。
const FIXTURES = [
  { source: 'kw', info: { type: '128k', musicInfo: { id: '12625128', name: 'Test', artist: 'Test', interval: '04:00' } } },
  { source: 'kg', info: { type: '128k', musicInfo: { id: 'f5b2e6c7d0af8e6e4b0b0c0d0e0f0a0b', name: 'Test', artist: 'Test', interval: '04:00' } } },
  { source: 'tx', info: { type: '128k', musicInfo: { id: '003R0KfT2b8mSK', name: 'Test', artist: 'Test', interval: '04:00' } } },
  { source: 'wy', info: { type: '128k', musicInfo: { id: '18634666', name: 'Test', artist: 'Test', interval: '04:00' } } },
  { source: 'mg', info: { type: '128k', musicInfo: { id: '622236801792', name: 'Test', artist: 'Test', interval: '04:00' } } }
]

const EVENT_NAMES = { inited: 'inited', request: 'request' }

// 真实 HTTP（仅 --probe 用）：包装成 lx.request 的回调风格。
function realRequest(url, opts, cb) {
  if (typeof opts === 'function') {
    cb = opts
    opts = {}
  }
  const method = ((opts && opts.method) || 'get').toUpperCase()
  const headers = (opts && opts.headers) || {}
  return new Promise((resolve, reject) => {
    const fn = method === 'POST' ? https.request : https.get
    const req = fn(url, { method, headers, timeout: (opts && opts.timeout) || 8000 }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => {
        let body = data
        const ct = res.headers['content-type'] || ''
        if (/json/i.test(ct)) {
          try {
            body = JSON.parse(data)
          } catch (e) {
            /* keep raw */
          }
        }
        const resp = { statusCode: res.statusCode, headers: res.headers, body }
        if (cb) cb(null, resp)
        resolve(resp)
      })
    })
    req.setTimeout((opts && opts.timeout) || 8000, () => req.destroy(new Error('timeout')))
    req.on('error', (e) => {
      if (cb) cb(e)
      reject(e)
    })
    if (method === 'POST' && opts && opts.body != null) {
      req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
    }
    req.end()
  })
}

function makeSandbox(network) {
  const lx = {
    EVENT_NAMES,
    version: 'verify',
    env: {},
    currentScriptInfo: {},
    utils: { buffer: { from: (s) => Buffer.from(s, 'utf8'), bufToString: (b, enc) => b.toString(enc) } },
    request: network ? realRequest : (url, opts, cb) => {
      // 离线门禁：让请求永远 pending，而不是 reject —— 子源 init 期的请求若 reject
      // 会变成 unhandledRejection 直接把校验进程打挂。pending 相当于「网络不可达」。
      if (typeof opts === 'function') cb = opts
      return new Promise(() => {})
    },
    on: () => Promise.resolve(),
    send: () => Promise.resolve()
  }
  const script = { initSources: null, handler: null }
  lx.on = (name, fn) => {
    if (name === EVENT_NAMES.request) script.handler = fn
    return Promise.resolve()
  }
  lx.send = (name, data) => {
    if (name === EVENT_NAMES.inited) script.initSources = data
    return Promise.resolve()
  }

  const sandbox = {
    lx,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Date,
    Math,
    JSON,
    RegExp,
    Error,
    String,
    Number,
    Array,
    Object,
    Boolean,
    Buffer,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    fetch: network
      ? (url, opts) => {
          // Node 全局 fetch（18+）；老版本回退到 https 包装
          if (typeof globalThis.fetch === 'function') return globalThis.fetch(url, opts)
          return Promise.reject(new Error('fetch unavailable'))
        }
      : () => Promise.reject(new Error('offline')),
    globalThis: null
  }
  sandbox.globalThis = sandbox
  script.sandbox = sandbox
  return script
}

async function main() {
  const s = makeSandbox(probe)
  vm.createContext(s.sandbox)
  vm.runInContext(code, s.sandbox, { timeout: 10000 })

  // 等 init 完成（引擎 initWait = 3000ms）
  await new Promise((r) => setTimeout(r, 3500))

  // ---- 硬门禁 2：init 注册 ---------------------------------------------------
  if (!s.initSources || !s.initSources.sources) {
    console.error('[硬门禁] FAIL: 子源未调用 send(inited)')
    process.exit(1)
  }
  const platforms = Object.keys(s.initSources.sources).filter(
    (p) => s.initSources.sources[p] && s.initSources.sources[p].type === 'music'
  )
  console.log('[硬门禁] init 声明平台: ' + (platforms.join(', ') || '(无)'))
  if (platforms.length < minPlatforms) {
    console.error(`[硬门禁] FAIL: 可用平台 ${platforms.length} < 要求 ${minPlatforms}`)
    process.exit(1)
  }
  if (!s.handler) {
    console.error('[硬门禁] FAIL: 未注册 request handler')
    process.exit(1)
  }
  console.log(`[硬门禁] init 注册: PASS（${platforms.length} 平台，handler 就绪）`)

  // ---- 软诊断：真实 musicUrl ------------------------------------------------
  if (!probe) {
    console.log('（连通性诊断未开启：加 --probe 可真调一次 musicUrl）')
    // 子源 init 期起的定时轮询会挂住 Node 事件循环，硬门禁判定完就显式退出
    process.exit(0)
  }
  console.log('[软诊断] musicUrl 连通性（不阻断发布）:')
  for (const fx of FIXTURES) {
    if (!platforms.includes(fx.source)) continue
    try {
      const url = await Promise.race([
        Promise.resolve(s.handler({ action: 'musicUrl', source: fx.source, info: fx.info })),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000))
      ])
      console.log(`  ${fx.source}: ${typeof url === 'string' && /^https?:\/\//.test(url) ? 'OK ' + url.slice(0, 90) : '无直链 ' + String(url).slice(0, 120)}`)
    } catch (e) {
      console.log(`  ${fx.source}: FAIL ${e.message}`)
    }
  }
  process.exit(0)
}

process.on('unhandledRejection', () => {})
process.on('uncaughtException', (e) => {
  // 子源 init 期可能起定时轮询，离线环境下偶发；只记录不中断硬门禁
  console.warn('[沙箱] 忽略子源异步异常: ' + (e && e.message))
})

main().catch((e) => {
  console.error(e.stack || e)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * test_sources.js —— 逐源端到端可用性测试（真调 musicUrl + 探活直链）。
 *
 * 与 verify_lx.js --probe 的区别：
 *   - verify 用单个 id 字段 + name='Test'，子源取不到 id 时拼出 id=undefined 的
 *     假阳性 URL；本脚本给每个平台填满所有常见 id 别名字段。
 *   - verify 只看 URL 字符串格式；本脚本对返回的 URL 发 Range GET，校验
 *     HTTP 状态、音频 magic、声明字节数，排除「提示音 / 空路径 / 302 到 403」。
 *
 * 判定：一个源只要在任一平台的任一音质拿到「合格直链」即 PASS；全平台失败 = FAIL。
 * 输出：lx-tested-good.json（供 build_lx.js --tested 过滤）与控制台表格。
 *
 * 用法：node test_sources.js [--out FILE] [--concurrency N] [--timeout MS]
 */
'use strict'

const fs = require('fs')
const path = require('path')
const https = require('https')
const http = require('http')
const vm = require('vm')

const ROOT = __dirname
const POOL_FILE = path.join(ROOT, 'lx-sources-pool.json')
const OUT_FILE = path.join(ROOT, 'lx-tested-good.json')
const argv = process.argv.slice(2)
const val = (n, d) => { const i = argv.indexOf('--' + n); return i < 0 ? d : argv[i + 1] }
const OUT = val('out', OUT_FILE)
const CONCURRENCY = Number(val('concurrency', 6))
const TIMEOUT = Number(val('timeout', 12000))
const ONLY = val('only', '') ? val('only', '').split(',').map((s) => s.trim()).filter(Boolean) : null

// 每个平台的真实歌曲 id，同时填进所有常见别名字段，兼容不同子源取不同字段。
const SONGS = {
  kw: { id: '12625128', songid: '12625128', songId: '12625128', rid: '12625128', musicId: '12625128', name: 'Test', artist: 'Test', interval: '04:00' },
  kg: { id: 'f5b2e6c7d0af8e6e4b0b0c0d0e0f0a0b', hash: 'f5b2e6c7d0af8e6e4b0b0c0d0e0f0a0b', songid: 'f5b2e6c7d0af8e6e4b0b0c0d0e0f0a0b', name: 'Test', artist: 'Test', interval: '04:00' },
  tx: { id: '003R0KfT2b8mSK', songmid: '003R0KfT2b8mSK', mid: '003R0KfT2b8mSK', strMediaMid: '003R0KfT2b8mSK', mediaMid: '003R0KfT2b8mSK', songId: '003R0KfT2b8mSK', name: 'Test', artist: 'Test', interval: '04:00' },
  wy: { id: '18634666', songid: '18634666', songId: '18634666', name: 'Test', artist: 'Test', interval: '04:00' },
  mg: { id: '622236801792', songid: '622236801792', songId: '622236801792', name: 'Test', artist: 'Test', interval: '04:00' }
}
const QUALITY = '128k'

function fetchText(url, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const fn = url.startsWith('http:') ? http.get : https.get
    const req = fn(url, { headers: { 'User-Agent': 'lx-route-b-test/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        return fetchText(res.headers.location, timeout).then(resolve, reject)
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)) }
      let d = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (d += c))
      res.on('end', () => resolve(d))
    })
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

function realRequest(url, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {} }
  opts = opts || {}
  const method = (opts.method || 'get').toUpperCase()
  const fn = method === 'POST' ? (url.startsWith('http:') ? http.request : https.request) : (url.startsWith('http:') ? http.get : https.get)
  return new Promise((resolve, reject) => {
    const req = fn(url, { method, headers: opts.headers || {}, timeout: opts.timeout || 8000 }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => {
        let body = data
        if (/json/i.test(res.headers['content-type'] || '')) { try { body = JSON.parse(data) } catch (e) {} }
        const resp = { statusCode: res.statusCode, headers: res.headers, body }
        if (cb) cb(null, resp)
        resolve(resp)
      })
    })
    req.setTimeout(opts.timeout || 8000, () => req.destroy(new Error('timeout')))
    req.on('error', (e) => { if (cb) cb(e); reject(e) })
    if (method === 'POST' && opts.body != null) req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
    req.end()
  })
}

const quiet = { log: () => {}, warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }
// 有的源用 console.group/groupEnd/table/time/timeEnd 做调试输出，沙箱要补齐避免假阴性
for (const m of ['group', 'groupEnd', 'table', 'time', 'timeEnd', 'trace', 'dir', 'clear']) quiet[m] = () => {}

function makeSandbox() {
  const state = { initSources: null, handler: null }
  const EVENT_NAMES = { inited: 'inited', request: 'request' }
  const lx = {
    EVENT_NAMES, version: 'test', env: {}, currentScriptInfo: {},
    utils: { buffer: { from: (s) => Buffer.from(s, 'utf8'), bufToString: (b, e) => b.toString(e) } },
    request: realRequest,
    on: (name, fn) => { if (name === 'request' || name === EVENT_NAMES.request) state.handler = fn; return Promise.resolve() },
    send: (name, data) => { if (name === 'inited' || name === EVENT_NAMES.inited) state.initSources = data; return Promise.resolve() },
    getLocalMusicList: () => Promise.resolve([]),
    getMusicInfo: () => Promise.resolve({})
  }
  const sandbox = {
    lx, on: lx.on, send: lx.send, EVENT_NAMES,
    console: quiet, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Date, Math, JSON, RegExp, Error, TypeError, String, Number, Array, Object, Boolean,
    Buffer, TextDecoder, TextEncoder, URL, URLSearchParams, Map, Set,
    encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    fetch: (u, o) => (typeof globalThis.fetch === 'function' ? globalThis.fetch(u, o) : Promise.reject(new Error('fetch unavailable'))),
    globalThis: null
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  return { sandbox, state }
}

// Range GET 探活：状态 + 音频 magic + 声明字节数。
function probeAudio(url) {
  return new Promise((resolve) => {
    let parsed
    try { parsed = new URL(url) } catch (e) { return resolve({ ok: false, reason: 'bad-url' }) }
    if (!/^https?:$/.test(parsed.protocol)) return resolve({ ok: false, reason: 'bad-scheme' })
    const fn = parsed.protocol === 'https:' ? https.get : http.get
    const req = fn(url, { headers: { Range: 'bytes=0-2047', 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return resolve({ ok: false, reason: 'HTTP ' + res.statusCode }) }
      const first = []
      let got = 0
      res.on('data', (c) => { got += c.length; if (first.length === 0) first.push(c) })
      res.on('end', () => {
        const b = Buffer.concat(first)
        const s3 = b.length >= 3 ? b.slice(0, 3).toString('latin1') : ''
        const s4 = b.length >= 4 ? b.slice(0, 4).toString('latin1') : ''
        const s8 = b.length >= 8 ? b.slice(4, 8).toString('latin1') : ''
        let magic = ''
        if (s3 === 'ID3' || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) magic = 'mp3'
        else if (s4 === 'fLaC') magic = 'flac'
        else if (s8 === 'ftyp') magic = 'mp4'
        else if (s4 === 'OggS') magic = 'ogg'
        else if (s4 === 'RIFF') magic = 'wav'
        const range = res.headers['content-range'] || ''
        const len = res.headers['content-length'] || ''
        const total = parseInt(String(range).split('/').pop() || String(len), 10) || got
        const ok = !!magic && total > 65536
        resolve({ ok, reason: ok ? magic + ' ' + total + 'B' : (magic ? 'too-small ' + total + 'B' : 'no-audio-magic'), magic, total, status: res.statusCode })
      })
    })
    req.setTimeout(8000, () => req.destroy(new Error('probe-timeout')))
    req.on('error', (e) => resolve({ ok: false, reason: e.message }))
  })
}

async function testOne(src, platforms) {
  let code
  try { code = await fetchText(src.url) } catch (e) { return { name: src.name, status: 'FAIL', reason: 'fetch: ' + e.message, results: {} } }
  const { sandbox, state } = makeSandbox()
  try {
    vm.createContext(sandbox)
    vm.runInContext(code, sandbox, { timeout: 10000 })
  } catch (e) {
    return { name: src.name, status: 'FAIL', reason: 'eval: ' + String(e.message).slice(0, 120), results: {} }
  }
  await new Promise((r) => setTimeout(r, 3500)) // 等 init（聚合源如 juhe 要拉远端 init.conf，3s 不够）

  const declared = state.initSources && state.initSources.sources
    ? Object.keys(state.initSources.sources).filter((p) => state.initSources.sources[p] && state.initSources.sources[p].type === 'music')
    : []
  if (!state.handler || !declared.length) {
    return { name: src.name, status: 'FAIL', reason: 'no init/handler (declared: ' + declared.join(',') + ')', declared, results: {} }
  }

  const results = {}
  const targets = platforms.filter((p) => declared.includes(p))
  await Promise.all(targets.map(async (p) => {
    try {
      const url = await Promise.race([
        Promise.resolve(state.handler({ action: 'musicUrl', source: p, info: { type: QUALITY, musicInfo: SONGS[p] } })),
        new Promise((_, rej) => setTimeout(() => rej(new Error('handler-timeout')), TIMEOUT))
      ])
      const u = typeof url === 'string' ? url : (url && typeof url.url === 'string' ? url.url : '')
      if (!/^https?:\/\//.test(u)) { results[p] = { ok: false, reason: 'no-url: ' + String(url).slice(0, 100) }; return }
      if (/undefined|null|NaN/.test(u)) { results[p] = { ok: false, reason: 'placeholder-id in URL: ' + u.slice(0, 120) }; return }
      const pr = await probeAudio(u)
      results[p] = { ok: pr.ok, reason: pr.reason, url: u.slice(0, 200) }
    } catch (e) {
      results[p] = { ok: false, reason: String(e && e.message || e).slice(0, 120) }
    }
  }))

  const good = Object.values(results).filter((r) => r.ok).length
  return {
    name: src.name,
    status: good > 0 ? 'PASS' : 'FAIL',
    reason: good ? good + ' 平台出可播直链' : '全平台无合格直链',
    declared, results
  }
}

async function batch(items, size, fn) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)))
  return out
}

async function main() {
  const pool = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'))
  const sources = ONLY ? pool.sources.filter((s) => ONLY.includes(s.name)) : pool.sources
  console.log(`逐源端到端测试：${sources.length} 个源 × ${pool.platforms.length} 平台，并发 ${CONCURRENCY}`)
  const results = await batch(sources, CONCURRENCY, (s) => testOne(s, pool.platforms))

  const good = results.filter((r) => r.status === 'PASS').map((r) => r.name)
  const bad = results.filter((r) => r.status === 'FAIL')

  console.log('\n===== 结果 =====')
  for (const r of results) {
    const marks = pool.platforms.map((p) => {
      const x = r.results[p]
      if (!x) return p + ':-'
      return p + ':' + (x.ok ? '✓' : '✗(' + x.reason.slice(0, 30) + ')')
    }).join(' ')
    console.log(`${r.status === 'PASS' ? '✅' : '❌'} ${r.name.padEnd(12)} ${marks}`)
  }
  console.log(`\nPASS ${good.length} / ${results.length}: ${good.join(', ')}`)
  if (bad.length) console.log(`FAIL ${bad.length}: ${bad.map((b) => b.name + ' (' + b.reason + ')').join(', ')}`)

  const report = { updated_at: new Date().toISOString(), partial: !!ONLY, good, results }
  const target = ONLY ? OUT.replace(/\.json$/, '.retest.json') : OUT
  fs.writeFileSync(target, JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(`\n报告写入 ${path.relative(ROOT, target)}`)
  process.exit(0)
}

process.on('unhandledRejection', () => {})
process.on('uncaughtException', (e) => console.warn('[沙箱] 忽略异步异常: ' + (e && e.message)))
main().catch((e) => { console.error(e.stack || e); process.exit(1) })

// lib/core.js —— 采集/编码/判定共用的小工具（零第三方依赖）
const http = require('http')
const https = require('https')
const fs = require('fs')

// ---------- URL 归一化 ----------
// 去掉 ?url= 代理包装、去掉尾部斜杠（保留大小写，用于展示/请求）
function cleanApi(u) {
  return String(u || '').trim().split('?url=')[0].replace(/\/+$/, '')
}
// 归一化键：小写，用于去重
function norm(u) {
  return cleanApi(u).toLowerCase()
}
// 同站判定用的主机名
function hostOf(u) {
  try {
    return new URL(cleanApi(u)).hostname.toLowerCase()
  } catch (e) {
    return ''
  }
}

// ---------- 成人内容判定 ----------
// 名字正则只是**初筛**，最终以 adult.json 显式清单为准（见 build_variants.js）
// 词表已收敛到 lib/adult-terms.js，与书源/直播管线共用，防止漏进 /sfw
const { ADULT_NAME_RE } = require('./adult-terms')
function isAdultName(name, key) {
  return ADULT_NAME_RE.test(String(name || '') + ' ' + String(key || ''))
}

// 名字去重键：剥掉 🔞/AV- 前缀、emoji、括号与空白，只留中文/字母数字
function dedupeNameKey(name) {
  return String(name || '')
    .replace(/^\s*(🔞|AV-|AV)\s*/i, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase()
}

// ---------- 带重定向的极简 HTTP 客户端 ----------
const REDIRECT = [301, 302, 303, 307, 308]
const CERT_ERRORS = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
])

function fetchRaw(url, opts = {}) {
  const timeout = opts.timeout || 12000
  const hops = opts.hops || 5
  // P1-2：显式 opt-in 才允许证书降级。旧代码语义完全倒置（默认反而放行、insecure:true 反而校验）。
  // 现改为：allowInsecure 是本次请求的固定许可；verifyCert 是每一跳的当前校验状态。
  const allowInsecure = opts.insecure === true
  // 响应体上限：短剧清单只有几百 KB，2MB 足够；书源是 9MB 量级，必须显式放大。
  // 超限不静默截断成半截 JSON，而是标 truncated，让调用方自己判断。
  const maxBytes = opts.maxBytes || 2_000_000
  const started = Date.now()

  return new Promise((resolve) => {
    const step = (cur, left, verifyCert) => {
      if (left <= 0) return resolve({ ok: false, reason: '重定向过多', ms: Date.now() - started })
      let u
      try {
        u = new URL(cur)
      } catch (e) {
        return resolve({ ok: false, reason: 'URL 非法', ms: Date.now() - started })
      }
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || undefined,
          path: u.pathname + u.search,
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36',
            Accept: 'application/json,text/plain,*/*',
          },
          timeout,
          rejectUnauthorized: verifyCert,
        },
        (res) => {
          if (REDIRECT.includes(res.statusCode) && res.headers.location) {
            res.resume()
            let next
            try {
              next = new URL(res.headers.location, cur).toString()
            } catch (e) {
              return resolve({ ok: false, reason: '重定向地址非法', ms: Date.now() - started })
            }
            return step(next, left - 1, verifyCert)
          }
          const chunks = []
          let size = 0
          let truncated = false
          res.setEncoding('utf8')
          res.on('data', (c) => {
            if (truncated) return
            size += Buffer.byteLength(c)
            if (size > maxBytes) {
              truncated = true
              chunks.length = 0
              return
            }
            chunks.push(c)
          })
          res.on('end', () =>
            resolve({
              ok: !truncated,
              status: res.statusCode,
              body: truncated ? '' : chunks.join(''),
              truncated,
              reason: truncated ? '响应超过 ' + maxBytes + ' 字节上限' : undefined,
              ms: Date.now() - started,
              insecure: !verifyCert,
            })
          )
        }
      )
      req.on('timeout', () => {
        req.destroy()
        resolve({ ok: false, reason: '超时 ' + timeout + 'ms', ms: Date.now() - started })
      })
      req.on('error', (e) => {
        // 证书问题：只有在「当前在校验」且「本次请求允许降级」时，才关闭校验重试一次
        if (verifyCert && allowInsecure && CERT_ERRORS.has(e.code)) return step(cur, left, false)
        resolve({ ok: false, reason: e.code || e.message || 'ERR', ms: Date.now() - started })
      })
      req.end()
    }
    step(url, hops, !allowInsecure)
  })
}

// 解析 JSON，失败返回 null
function parseJSON(text) {
  try {
    return JSON.parse(text)
  } catch (e) {
    return null
  }
}

// ---------- 并发队列：按顺序产出结果 ----------
async function pool(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  async function worker() {
    while (i < items.length) {
      const idx = i++
      try {
        out[idx] = await fn(items[idx], idx)
      } catch (e) {
        out[idx] = { ok: false, reason: e && e.message ? e.message : 'ERR' }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// ---------- 原子写入：先写 .tmp 再 rename，避免中途被杀留下截断/空文件 ----------
function atomicWriteFileSync(target, data, encoding) {
  const tmp = target + '.tmp.' + process.pid
  fs.writeFileSync(tmp, data, encoding)
  fs.renameSync(tmp, target)
}

module.exports = {
  cleanApi, norm, hostOf, isAdultName, dedupeNameKey,
  fetchRaw, parseJSON, pool, atomicWriteFileSync, ADULT_NAME_RE, CERT_ERRORS,
}

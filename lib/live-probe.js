// lib/live-probe.js —— 直播流零探活：GET 前 1-2KB 就 abort，零第三方依赖
// 只判断「能不能开始拉流」，不下载完整播放列表；失败时给出可记录的 reason。
const http = require('http')
const https = require('https')

const DEFAULT_TIMEOUT = 5000
const DEFAULT_BYTES = 2048
const REDIRECTS = [301, 302, 303, 307, 308]
const CONTENT_TYPE_RE = /video\/mpegurl|application\/vnd\.apple\.mpegurl|video\/mp2t|mpeg/i
const MAGIC_RE = /#EXTM3U|G\x1f\xfa|G\x1f\xfb|G\x1f\xfc|\x00\x00\x01\xba|\x00\x00\x01\xb3/

// 复用的请求头：部分源站会按 UA 拒绝非常规客户端
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36',
  Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,video/mp2t,*/*',
}

function probeStream(url, opts = {}) {
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : DEFAULT_TIMEOUT
  const bytesCap = Number(opts.bytes) > 0 ? Number(opts.bytes) : DEFAULT_BYTES
  const started = Date.now()

  return new Promise((resolve) => {
    let finished = false
    const finish = (result) => {
      if (finished) return
      finished = true
      resolve(result)
    }

    const step = (cur, hopsLeft, verifyCert) => {
      if (hopsLeft <= 0) return finish({ ok: false, reason: '重定向过多' })
      let u
      try {
        u = new URL(cur)
      } catch (e) {
        return finish({ ok: false, reason: 'URL 非法' })
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return finish({ ok: false, reason: '协议不支持: ' + u.protocol })
      }
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || undefined,
          path: u.pathname + u.search,
          method: 'GET',
          headers: HEADERS,
          timeout,
          rejectUnauthorized: verifyCert,
        },
        (res) => {
          const status = res.statusCode || 0
          const ct = String(res.headers['content-type'] || '')
          if (REDIRECTS.includes(status) && res.headers.location) {
            res.resume()
            let next
            try {
              next = new URL(res.headers.location, cur).toString()
            } catch (e) {
              return finish({ ok: false, reason: '重定向地址非法', status, ct })
            }
            req.destroy()
            return step(next, hopsLeft - 1, verifyCert)
          }
          if (status !== 200 && status !== 206) {
            res.resume()
            req.destroy()
            return finish({ ok: false, reason: 'HTTP ' + status, status, ct })
          }

          let body = ''
          res.setEncoding('utf8')
          const onData = (chunk) => {
            body += chunk
            if (Buffer.byteLength(body) >= bytesCap) {
              req.destroy() // 读够就 abort，不拉完整流
              evaluate()
            }
          }
          const onEnd = () => evaluate()
          const evaluate = () => {
            res.removeListener('data', onData)
            res.removeListener('end', onEnd)
            const mimeOk = CONTENT_TYPE_RE.test(ct)
            const bodyOk = MAGIC_RE.test(body.slice(0, 512))
            const ok = mimeOk || bodyOk
            finish({
              ok,
              reason: ok ? 'ok' : `响应头/响应体均非媒体流 (ct=${ct || 'none'})`,
              status,
              ct,
              ms: Date.now() - started,
            })
          }
          res.on('data', onData)
          res.on('end', onEnd)
        }
      )
      req.on('timeout', () => {
        req.destroy()
        finish({ ok: false, reason: `超时 ${timeout}ms`, ms: Date.now() - started })
      })
      req.on('error', (e) => {
        // 自签证书在直播源里很常见，仅探测场景自动降级重试一次（不写入/不改配置）
        if (verifyCert && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/i.test(e.code || e.message || '')) {
          return step(cur, hopsLeft, false)
        }
        finish({ ok: false, reason: e.code || e.message || 'ERR', ms: Date.now() - started })
      })
      req.end()
    }

    step(url, 3, true)
  })
}

module.exports = { probeStream }

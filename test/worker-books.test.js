import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import zlib from 'node:zlib'

// 回归测试：/books/* 必须回**明文**，压缩交给 Cloudflare 边缘协商。
//
// 曾经的 bug：worker 直接吐 KV 里预压缩的 `books:*:gz` 并自己打
// Content-Encoding: gzip。边缘对这类响应会按客户端 Accept-Encoding 重写编码，
// identity 客户端收到的是「gzip 字节 + Content-Encoding 被摘掉」，阅读（Legado）
// 的 OkHttp 不解压，Gson 报
//   ImportError: Expected BEGIN_ARRAY but was STRING at line 1 column 1 path $
// 所以这里钉死三件事：只读明文键、不自己打 Content-Encoding、body 一定是可解析 JSON。

const workerUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'CORSAPI', '_worker.js')).href

const META = JSON.stringify({ generatedAtCST: '2026-12-07 22:09:27 CST', counts: { sfw: 1854 } })
const SFW = JSON.stringify([{ bookSourceName: 'a', bookSourceUrl: 'https://a.com' }])

// 假 KV 里**真放一份 gzip 字节**的 `:gz` 键 —— 老代码会读它并直接吐出去，
// 这正是被边缘搞坏的那条路径。不放的话回归测试就抓不到真正的 bug。
function gz(text) {
  return zlib.gzipSync(Buffer.from(text, 'utf8'))
}

function makeEnv() {
  const asked = []
  return {
    asked,
    env: {
      KV: {
        get: async (key, type) => {
          asked.push(key)
          const table = {
            'books:meta': META,
            'books:sfw': SFW,
            'books:meta:gz': gz(META),
            'books:sfw:gz': gz(SFW),
          }
          const v = table[key]
          if (v == null) return null
          if (type === 'arrayBuffer') {
            const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8')
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
          }
          return v
        },
      },
    },
  }
}

async function callWorker(pathAndQuery, acceptEncoding) {
  // 每个用例都用全新模块实例，避免 Caches API 状态串味
  const { default: worker } = await import(workerUrl)
  const headers = {}
  if (acceptEncoding) headers['accept-encoding'] = acceptEncoding
  const req = new Request('https://hy.663.de5.net' + pathAndQuery, { headers })
  const { env } = makeEnv()
  const prev = globalThis.caches
  delete globalThis.caches
  try {
    const resp = await worker.fetch(req, env)
    const buf = Buffer.from(await resp.arrayBuffer())
    return { resp, buf, body: buf.toString('utf8') }
  } finally {
    if (prev !== undefined) globalThis.caches = prev
  }
}

test('/books/meta 在 identity 下回明文 JSON，且不带 Content-Encoding', async () => {
  const { resp, buf, body } = await callWorker('/books/meta?t=identity')
  assert.equal(resp.status, 200)
  assert.equal(resp.headers.get('content-encoding'), null, '不该自己声称 gzip')
  assert.notEqual(buf[0], 0x1f, 'body 不能是 gzip 魔数开头')
  assert.doesNotThrow(() => JSON.parse(body), 'body 必须是合法 JSON')
})

test('/books/meta 在 gzip 下也回明文（压缩由边缘做）', async () => {
  const { resp, buf, body } = await callWorker('/books/meta?t=gzip', 'gzip')
  assert.equal(resp.status, 200)
  assert.equal(resp.headers.get('content-encoding'), null, 'Content-Encoding 交给边缘')
  assert.doesNotThrow(() => JSON.parse(body))
  assert.equal(body, META, '两个客户端应当拿到同一份明文')
})

test('三种 Accept-Encoding 拿到的 body 完全一致', async () => {
  const bodies = []
  for (const ae of ['identity', 'gzip', 'br']) {
    bodies.push((await callWorker('/books/meta?t=' + ae, ae)).buf)
  }
  assert.ok(bodies[0].equals(bodies[1]) && bodies[1].equals(bodies[2]), 'body 不应随 Accept-Encoding 变化')
})

test('绝不读预压缩的 :gz 键', async () => {
  const worker = (await import(workerUrl)).default
  const { env, asked } = makeEnv()
  delete globalThis.caches
  await worker.fetch(new Request('https://hy.663.de5.net/books/meta', { headers: { 'accept-encoding': 'gzip' } }), env)
  assert.ok(!asked.some((k) => k.endsWith(':gz')), `不该请求 gz 键，实际请求了：${asked.join(', ')}`)
})

test('/books/sfw 的 body 是合法 JSON 数组', async () => {
  const { resp, body } = await callWorker('/books/sfw?t=sfw', 'identity')
  assert.equal(resp.status, 200)
  const arr = JSON.parse(body)
  assert.ok(Array.isArray(arr) && arr.length === 1)
})

test('KV 为空时回 503 且是 JSON 错误体', async () => {
  const worker = (await import(workerUrl)).default
  delete globalThis.caches
  const resp = await worker.fetch(
    new Request('https://hy.663.de5.net/books/full', { headers: { 'accept-encoding': 'identity' } }),
    { KV: { get: async () => null } }
  )
  assert.equal(resp.status, 503)
  const text = await resp.text()
  assert.doesNotThrow(() => JSON.parse(text))
})

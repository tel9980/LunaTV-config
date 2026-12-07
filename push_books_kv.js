// push_books_kv.js —— 把书源数据推到 Cloudflare KV
//
// 为什么走 KV 而不是 Pages 静态资产：
//   书源全量 11.7MB / 干净版 9.6MB，塞进 dist 会让每次部署上传几十 MB，
//   而 KV 单值上限 25MB，放得下，且取值不占部署体积。
const fs = require('fs')

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || ''
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || ''
const NS = process.env.BOOKS_KV_NAMESPACE || 'a99b872d3e024c17a138b3405bda0398'

const FILES = [
  { file: 'books-sfw.json', key: 'books:sfw' },
  { file: 'books-full.json', key: 'books:full' },
  { file: 'books-meta.json', key: 'books:meta' },
]

async function put(key, body, contentType) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${NS}/values/${encodeURIComponent(key)}`
  const t0 = Date.now()
  const res = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': contentType || 'application/json' },
    body,
  })
  if (!res.ok) console.log('   ', (await res.text()).slice(0, 200))
  return { ok: res.ok, ms: Date.now() - t0, status: res.status }
}

;(async () => {
  if (!ACCOUNT || !TOKEN) {
    console.error('缺少 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN，跳过 KV 推送')
    process.exit(1)
  }
  let failed = 0
  for (const { file, key } of FILES) {
    if (!fs.existsSync(file)) {
      console.error(`❌ 缺文件 ${file}`)
      failed++
      continue
    }
    const text = fs.readFileSync(file, 'utf8')
    const mb = (Buffer.byteLength(text) / 1048576).toFixed(2)

    // 明文一份：兼容不认压缩头的客户端
    const r1 = await put(key, text, 'application/json')
    if (r1.ok) console.log(`✅ ${key.padEnd(12)} ${mb.padStart(6)}MB  ${r1.ms}ms`)
    else { console.error(`❌ ${key} HTTP ${r1.status}`); failed++; continue }

    // 不再写 `${key}:gz`：worker 现在统一回明文，压缩交给 Cloudflare 边缘协商。
    // 自己吐预压缩字节反而会被边缘按客户端 Accept-Encoding 重写编码，
    // 导致 identity 客户端拿到 gzip 二进制却看不到 Content-Encoding（Legado 导入报错）。
  }
  if (failed) process.exit(1)
  console.log('KV 推送完成')
})()

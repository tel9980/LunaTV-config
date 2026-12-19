// aggregate_books.js —— 每周一次：抓上游「阅读」书源，合并去重，产出干净版/全量版
//
// 与短剧清单（aggregate.js）刻意分开：
//   - 书源是数组，字段完全不同，合并规则也不同
//   - 体积大（9MB 量级），不能塞进每天的 Pages 打包，改走 KV
//   - 更新频率低（周更即可），没必要每天跑
const fs = require('fs')
const crypto = require('crypto')
const { fetchRaw, atomicWriteFileSync } = require('./lib/core')
const { buildBookPacks } = require('./lib/books')

// 上游：都是国内可直连的 raw 地址；某个挂了不影响其它
const UPSTREAMS = [
  { name: 'luanmuc', url: 'https://raw.githubusercontent.com/luanmuc/legado-book-sources/main/books.json' },
  { name: 'scaryburial', url: 'https://raw.githubusercontent.com/scaryburial/legado-book-sources/master/cat/Novel.json' },
  { name: 'scaryburial-all', url: 'https://raw.githubusercontent.com/scaryburial/legado-book-sources/master/cat/All.json' },
  { name: 'scaryburial-comic', url: 'https://raw.githubusercontent.com/scaryburial/legado-book-sources/master/cat/Comic.json' },
]

// 周更门禁：合并后少于这个数就认为上游有问题，不覆盖线上
const MIN_TOTAL = 800
// 相对上次跌超过这个比例也拦住
const MIN_RATIO = 0.8

async function pull() {
  const lists = []
  const report = []
  for (const up of UPSTREAMS) {
    const t0 = Date.now()
    try {
      const res = await fetchRaw(up.url, { timeout: 180000, hops: 5, insecure: true, maxBytes: 64 * 1048576 })
      if (!res.ok) throw new Error(res.reason || ('HTTP ' + res.status))
      const arr = JSON.parse(res.body)
      if (!Array.isArray(arr)) throw new Error('不是数组')
      lists.push(arr)
      report.push({ name: up.name, ok: true, count: arr.length, ms: Date.now() - t0 })
      console.log(`✅ ${up.name.padEnd(18)} ${String(arr.length).padStart(5)} 条  ${Date.now() - t0}ms`)
    } catch (e) {
      report.push({ name: up.name, ok: false, error: String(e.message || e), ms: Date.now() - t0 })
      console.log(`❌ ${up.name.padEnd(18)} ${e.message || e}`)
    }
  }
  return { lists, report }
}

function writeJSON(file, data) {
  atomicWriteFileSync(file, JSON.stringify(data) + '\n')
}

;(async () => {
  const dryRun = process.argv.includes('--dry-run')
  const { lists, report } = await pull()

  const packs = buildBookPacks(lists)
  const s = packs.stats
  console.log(`\n合并：输入 ${s.input} → 可用唯一 ${s.unique}（重复 ${s.dup}，不合格 ${s.bad}）`)
  console.log(`干净版 ${s.sfw} 条 / 全量 ${packs.full.length} 条`)

  // 比重：上次线上有多少条
  let prev = null
  if (fs.existsSync('books-meta.json')) {
    try { prev = JSON.parse(fs.readFileSync('books-meta.json', 'utf8')) } catch (e) {}
  }
  const prevTotal = prev && prev.counts ? prev.counts.full : null

  const reasons = []
  if (packs.full.length < MIN_TOTAL) reasons.push(`可用 ${packs.full.length} 条 < 下限 ${MIN_TOTAL}`)
  if (prevTotal && packs.full.length < prevTotal * MIN_RATIO) {
    reasons.push(`本次 ${packs.full.length} < 上次 ${prevTotal} × ${MIN_RATIO}`)
  }
  if (reasons.length) {
    console.error('\n🚨 书源门禁未通过，不写文件：')
    for (const r of reasons) console.error('   - ' + r)
    process.exit(1)
  }

  const now = new Date()
  const cst = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST'
  const meta = {
    generatedAt: now.toISOString(),
    generatedAtCST: cst,
    counts: { full: packs.full.length, sfw: packs.sfw.length, adult: packs.full.length - packs.sfw.length },
    sources: report,
  }

  const sfwText = JSON.stringify(packs.sfw)
  const fullText = JSON.stringify(packs.full)

  if (dryRun) {
    console.log('\n[--dry-run] 不写文件')
  } else {
    writeJSON('books-sfw.json', packs.sfw)
    writeJSON('books-full.json', packs.full)
    atomicWriteFileSync('books-meta.json', JSON.stringify(meta, null, 2) + '\n')
    console.log('\n已写入 books-sfw.json / books-full.json / books-meta.json')
  }

  console.log(`体积：干净版 ${(Buffer.byteLength(sfwText) / 1048576).toFixed(2)}MB / 全量 ${(Buffer.byteLength(fullText) / 1048576).toFixed(2)}MB`)
  console.log(`校验：干净版 sha256 ${crypto.createHash('sha256').update(sfwText).digest('hex').slice(0, 16)}`)
})().catch(e => {
  console.error('书源聚合失败：', e)
  process.exit(1)
})

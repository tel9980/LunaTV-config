// aggregate_live.js —— 抓公开 IPTV 直播列表，合并去重，产出 live.m3u / live.txt
//
// 和书源、短剧都不一样：
//   - 产物很小（百 KB 级），可以直接进 Pages 打包，不必走 KV
//   - 但失效极快，不适合每天全量重跑，也不适合给每个频道留一堆备用地址
//   - 因此口径是「按频道名去重、每频道留一条最优地址」，宁可少不可乱
const fs = require('fs')
const crypto = require('crypto')
const { fetchRaw, pool, atomicWriteFileSync } = require('./lib/core')
const { buildLive, toM3U, toTXT } = require('./lib/live')

// 上游：都实测可直连。weight 越大越优先（同频道多个地址时选它）
const UPSTREAMS = [
  { name: 'guovin', url: 'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/result.m3u', weight: 3 },
  { name: 'suxuang', url: 'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u', weight: 3 },
  { name: 'zbefine', url: 'https://raw.githubusercontent.com/zbefine/iptv/main/iptv.m3u', weight: 2 },
  { name: 'vbskycn', url: 'https://raw.githubusercontent.com/vbskycn/iptv/master/tv/iptv4.m3u', weight: 2 },
  { name: 'iptv-org', url: 'https://iptv-org.github.io/iptv/countries/cn.m3u', weight: 1 },
  { name: 'hujingguang', url: 'https://raw.githubusercontent.com/hujingguang/ChinaIPTV/main/cnTV_AutoUpdate.m3u8', weight: 1 },
  { name: 'fanmingming', url: 'https://raw.githubusercontent.com/fanmingming/live/main/tv/m3u/index.m3u', weight: 1 },
]

// 门禁：合并后频道数少于这个数，认为上游集体异常，不覆盖线上
const MIN_CHANNELS = 300
// 相对上次跌超过这个比例也拦住
const MIN_RATIO = 0.75
// 至少要有这么多个上游成功
const MIN_UPSTREAMS_OK = 2

async function pull() {
  const t0 = Date.now()
  const results = await pool(UPSTREAMS, 4, async (up) => {
    const t1 = Date.now()
    const res = await fetchRaw(up.url, { timeout: 60000, hops: 5, insecure: true, maxBytes: 8 * 1048576 })
    if (!res.ok) throw new Error(res.reason || 'HTTP ' + res.status)
    console.log(`✅ ${up.name.padEnd(14)} ${String(Buffer.byteLength(res.body)).padStart(7)}B  ${Date.now() - t1}ms`)
    return { name: up.name, ok: true, weight: up.weight, text: res.body }
  })

  const packs = []
  const report = []
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    if (r && r.ok) {
      packs.push({ name: r.name, text: r.text })
      report.push({ name: UPSTREAMS[i].name, ok: true, bytes: Buffer.byteLength(r.text) })
    } else {
      report.push({ name: UPSTREAMS[i].name, ok: false, error: (r && r.reason) || '未知错误' })
      console.log(`❌ ${UPSTREAMS[i].name.padEnd(14)} ${(r && r.reason) || '未知错误'}`)
    }
  }
  return { packs, report, weights: Object.fromEntries(UPSTREAMS.map((u) => [u.name, u.weight])), ms: Date.now() - t0 }
}

;(async () => {
  const dryRun = process.argv.includes('--dry-run')
  const { packs, report, weights } = await pull()

  const okCount = report.filter((r) => r.ok).length
  const built = buildLive(packs, { weights })
  const s = built.stats

  console.log(`\n合并：输入 ${s.input} → 去伪 ${s.bad} → 成人 ${s.adult} → 去重 ${s.dup} → 唯一频道 ${s.channels}，分组 ${s.groups}`)

  let prev = null
  if (fs.existsSync('live-meta.json')) {
    try { prev = JSON.parse(fs.readFileSync('live-meta.json', 'utf8')) } catch (e) {}
  }
  const prevCount = prev && prev.counts ? prev.counts.channels : null

  const reasons = []
  if (okCount < MIN_UPSTREAMS_OK) reasons.push(`只有 ${okCount} 个上游成功 < 下限 ${MIN_UPSTREAMS_OK}`)
  if (s.channels < MIN_CHANNELS) reasons.push(`频道 ${s.channels} < 下限 ${MIN_CHANNELS}`)
  if (prevCount && s.channels < prevCount * MIN_RATIO) reasons.push(`本次 ${s.channels} < 上次 ${prevCount} × ${MIN_RATIO}`)
  if (reasons.length) {
    console.error('\n🚨 直播源门禁未通过，不写文件：')
    for (const r of reasons) console.error('   - ' + r)
    process.exit(1)
  }

  const now = new Date()
  const cst = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST'

  const m3u = toM3U(built.channels)
  const txt = toTXT(built.channels)
  const gz = require('zlib').gzipSync(Buffer.from(m3u))

  const meta = {
    generatedAt: now.toISOString(),
    generatedAtCST: cst,
    counts: {
      channels: s.channels,
      groups: s.groups,
      m3u: Buffer.byteLength(m3u),
      m3uGz: gz.length,
      txt: Buffer.byteLength(txt),
    },
    groups: built.groups,
    sources: report,
  }

  if (dryRun) {
    console.log('\n[--dry-run] 不写文件')
    console.log('分组：' + built.groups.slice(0, 12).join(' / ') + (built.groups.length > 12 ? ' …' : ''))
  } else {
    atomicWriteFileSync('live.m3u', m3u)
    atomicWriteFileSync('live.txt', txt)
    atomicWriteFileSync('live-meta.json', JSON.stringify(meta, null, 2) + '\n')
    console.log('\n已写入 live.m3u / live.txt / live-meta.json')
  }

  console.log(`体积：m3u ${(Buffer.byteLength(m3u) / 1024).toFixed(0)}KB / gzip ${(gz.length / 1024).toFixed(0)}KB / txt ${(Buffer.byteLength(txt) / 1024).toFixed(0)}KB`)
  console.log(`校验：m3u sha256 ${crypto.createHash('sha256').update(m3u).digest('hex').slice(0, 16)}`)
})().catch((e) => {
  console.error('直播源聚合失败：', e)
  process.exit(1)
})

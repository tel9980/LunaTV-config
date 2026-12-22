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
const liveProbe = require('./lib/live-probe')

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
// 相对近 7 次峰值的下限：防「每天跌一点」的温水煮青蛙
const PEAK_RATIO = 0.6
// 至少要有这么多个上游成功
const MIN_UPSTREAMS_OK = 2
const HISTORY_LEN = 7

// 门禁纯函数：单日跌幅 + 历史峰值基线，任一条不过就给出 reasons
function evaluateGate({ okCount, channelCount, prevCount, history = [] }) {
  const reasons = []
  if (okCount < MIN_UPSTREAMS_OK) reasons.push(`只有 ${okCount} 个上游成功 < 下限 ${MIN_UPSTREAMS_OK}`)
  if (channelCount < MIN_CHANNELS) reasons.push(`频道 ${channelCount} < 下限 ${MIN_CHANNELS}`)
  if (prevCount && channelCount < prevCount * MIN_RATIO) {
    reasons.push(`本次 ${channelCount} < 上次 ${prevCount} × ${MIN_RATIO}`)
  }
  const peak = Math.max(0, ...history.map((h) => Number(h && h.count) || 0))
  if (peak > 0 && channelCount < peak * PEAK_RATIO) {
    reasons.push(`本次 ${channelCount} < 近 ${HISTORY_LEN} 次峰值 ${peak} × ${PEAK_RATIO}`)
  }
  return { ok: reasons.length === 0, reasons, okCount: channelCount, peak }
}

// P2-11：单个上游失败重试 1 次（间隔 1s），避免偶发抖动把上游判死
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function fetchWithRetry(url) {
  const opts = { timeout: 60000, hops: 5, insecure: true, maxBytes: 8 * 1048576 }
  let res = await fetchRaw(url, opts)
  if (!res.ok) {
    await sleep(1000)
    res = await fetchRaw(url, opts)
  }
  return res
}

async function pull() {
  const t0 = Date.now()
  const results = await pool(UPSTREAMS, 4, async (up) => {
    const t1 = Date.now()
    const res = await fetchWithRetry(up.url)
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

// P0-1：并发探活；入选 URL 不通就回退到该频道的下一个候选，全挂则丢弃。
// 返回 {channels, stats}；stats 里的 ok/fail/skip 写进 live-meta.json。
async function probeChannels(channels, env = process.env) {
  const enabled = String(env.LIVE_PROBE === undefined ? '1' : env.LIVE_PROBE) !== '0'
  const limit = Math.max(1, Number(env.LIVE_PROBE_CONCURRENCY) || 32)
  const stats = { enabled, ok: 0, fail: 0, skipped: 0, dropped: 0, fallbacks: 0, attempted: 0, total: channels.length }
  if (!enabled || !channels.length) {
    stats.skipped = channels.length
    return { channels, stats }
  }

  let cursor = 0
  const checked = new Array(channels.length)
  const worker = async () => {
    while (cursor < channels.length) {
      const i = cursor++
      checked[i] = await probeWithFallback(channels[i])
    }
  }
  let timeoutId
  // 探活阶段总预算 4 分钟：并发 32 下能覆盖绝大多数频道，又不至于拖垮 CI（整体 15min）
  const overallTimeout = new Promise((resolve) => {
    timeoutId = setTimeout(resolve, Math.max(240000, Number(env.LIVE_PROBE_BUDGET_MS) || 240000))
  })
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(limit, channels.length) }, worker)),
    overallTimeout,
  ])
  clearTimeout(timeoutId)

  const kept = []
  for (let i = 0; i < channels.length; i++) {
    const result = checked[i]
    if (!result) {
      // 总超时兜底：未跑完的频道按「探活未完成」处理，全部保留原选择
      stats.skipped++
      kept.push(channels[i])
    } else if (result.ok) {
      stats.ok++
      if (result.reason === 'fallback') stats.fallbacks++
      kept.push(result.ch)
    } else {
      stats.fail++
      stats.dropped++
    }
  }

  // 最重要的安全约束：探活成功率 < 30% 视为探活机制本身故障，
  // 本次全部保留原选择（只记 meta 不丢频道），并告警。
  const attempted = stats.ok + stats.fail
  stats.attempted = attempted
  const rate = attempted ? stats.ok / attempted : 0
  if (attempted > 0 && rate < 0.3) {
    console.warn(`⚠️ 探活成功率 ${(rate * 100).toFixed(1)}% < 30%，判定为探活机制故障：本次全部保留原选择`)
    stats.failOpen = true
    stats.ok = 0
    stats.fail = 0
    stats.dropped = 0
    stats.fallbacks = 0
    stats.skipped = channels.length
    return { channels, stats }
  }
  return { channels: kept, stats }
}

async function probeWithFallback(ch) {
  const candidates = ch.candidates && ch.candidates.length ? ch.candidates : [ch.url]
  let lastReason = ''
  for (const url of candidates) {
    const p = await liveProbe.probeStream(url, { timeout: 5000, bytes: 2048 })
    if (p.ok) {
      if (url !== ch.url) return { ok: true, ch: { ...ch, url }, reason: 'fallback', probe: p }
      return { ok: true, ch, reason: 'ok', probe: p }
    }
    lastReason = p.reason || 'fail'
  }
  return { ok: false, reason: lastReason, ch }
}

function writeGateFail({ reasons, count, at }) {
  const payload = { reasons, time: at, count, generatedAt: at }
  try {
    atomicWriteFileSync('live-gate-fail.json', JSON.stringify(payload, null, 2) + '\n')
  } catch (e) {
    console.error('写 live-gate-fail.json 失败：', e.message)
  }
}

async function main() {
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
  const history = prev && Array.isArray(prev.history) ? prev.history.slice(-HISTORY_LEN) : []

  const gate = evaluateGate({ okCount, channelCount: s.channels, prevCount, history })
  if (!gate.ok) {
    const now = new Date()
    console.error('\n🚨 直播源门禁未通过，不写文件：')
    for (const r of gate.reasons) console.error('   - ' + r)
    if (!dryRun) writeGateFail({ reasons: gate.reasons, count: s.channels, at: now.toISOString() })
    process.exit(1)
  }

  // 门禁通过后才做探活：上游异常时不用浪费几百次网络请求
  const probed = await probeChannels(built.channels)
  const channels = probed.channels
  const ps = probed.stats
  console.log(`探活：成功 ${ps.ok} / 失败 ${ps.fail} / 跳过 ${ps.skipped} / 丢弃 ${ps.dropped} / 回退 ${ps.fallbacks}`)

  const now = new Date()
  const cst = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST'

  const m3u = toM3U(channels, { epg: built.meta && built.meta.epg })
  const txt = toTXT(channels)
  const gz = require('zlib').gzipSync(Buffer.from(m3u))

  const sources = report.map((r) => {
    const parsed = s.upstreams.find((u) => u.name === r.name)
    return { ...r, parsed: parsed ? parsed.parsed : 0 }
  })

  const date = now.toISOString().slice(0, 10)
  const nextHistory = [...history, { date, count: channels.length }].slice(-HISTORY_LEN)
  const meta = {
    generatedAt: now.toISOString(),
    generatedAtCST: cst,
    counts: {
      channels: channels.length,
      groups: new Set(channels.map((c) => c.group)).size,
      m3u: Buffer.byteLength(m3u),
      m3uGz: gz.length,
      txt: Buffer.byteLength(txt),
    },
    groups: [...new Set(channels.map((c) => c.group))],
    sources,
    filterStats: { bad: s.bad, adult: s.adult, geo: s.geo, dup: s.dup },
    epg: built.meta && built.meta.epg ? built.meta.epg : '',
    probe: ps,
    lastGate: { ok: true, reasons: [], okCount: gate.okCount },
    history: nextHistory,
  }

  if (dryRun) {
    console.log('\n[--dry-run] 不写文件')
    console.log('分组：' + meta.groups.slice(0, 12).join(' / ') + (meta.groups.length > 12 ? ' …' : ''))
  } else {
    atomicWriteFileSync('live.m3u', m3u)
    atomicWriteFileSync('live.txt', txt)
    atomicWriteFileSync('live-meta.json', JSON.stringify(meta, null, 2) + '\n')
    console.log('\n已写入 live.m3u / live.txt / live-meta.json')
  }

  console.log(`体积：m3u ${(Buffer.byteLength(m3u) / 1024).toFixed(0)}KB / gzip ${(gz.length / 1024).toFixed(0)}KB / txt ${(Buffer.byteLength(txt) / 1024).toFixed(0)}KB`)
  console.log(`校验：m3u sha256 ${crypto.createHash('sha256').update(m3u).digest('hex').slice(0, 16)}`)
}

if (require.main === module) {
  main().then(() => {
    // 探活阶段的后台 socket 即使主流程结束也可能未关闭，显式退出避免 CI 卡到 timeout 被取消
    process.exit(0)
  }).catch((e) => {
    console.error('直播源聚合失败：', e)
    process.exit(1)
  })
}

module.exports = {
  UPSTREAMS,
  MIN_CHANNELS,
  MIN_RATIO,
  PEAK_RATIO,
  MIN_UPSTREAMS_OK,
  evaluateGate,
  probeChannels,
  probeWithFallback,
  fetchWithRetry,
  writeGateFail,
  pull,
  main,
}

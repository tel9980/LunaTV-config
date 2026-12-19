#!/usr/bin/env node
// aggregate.js —— 汇总上游清单 + 探活 + 维护源池/成人清单 + 健康门禁
//
// 相比旧版的关键改动：
//  1. 探活以**客户端真实请求**为准：先 ?ac=videolist，失败再裸请求；空 list 视为失败
//  2. 记录延迟、成功/失败计数，连续失败 3 次才从清单剔除（避免网络抖动误杀）
//  3. sources-pool.json 持久化源池：被剔除的源仍留在池里，恢复后自动回归
//  4. adult.json 显式成人清单，不再只依赖名字前缀
//  5. 健康门禁：可用源数低于「上次 80%」或「绝对下限」时直接失败，不写文件
//
// 用法：node aggregate.js [关键字] [--dry-run] [--verbose]
const fs = require('fs')
const path = require('path')
const { cleanApi, norm, fetchRaw, parseJSON, pool, isAdultName, dedupeNameKey, hostOf } = require('./lib/core')

const CONFIG_PATH = path.join(__dirname, 'LunaTV-config.json')
const POOL_PATH = path.join(__dirname, 'sources-pool.json')
const ADULT_PATH = path.join(__dirname, 'adult.json')

const CONCURRENCY = 8          // 并发低一点，减少上游被我们自己的并发打到限流
const TIMEOUT = 12000
const DROP_AFTER_FAILS = 3     // 有历史成功记录的源：连续失败 3 次才剔除
const MIN_ALIVE_RATIO = 0.8    // 门禁：不得低于上次可用数的 80%
const MIN_ALIVE_ABS = 60       // 门禁：绝对下限

const UPSTREAMS = [
  { name: 'hafrey1', url: 'https://raw.githubusercontent.com/hafrey1/LunaTV-config/main/LunaTV-config.json' },
  { name: 'vodtv', url: 'https://raw.githubusercontent.com/vodtv/api/main/LunaTV-config.json' },
  { name: 'heardic', url: 'https://raw.githubusercontent.com/heardic/MoonTV-config/main/MoonTV-config.json' },
  { name: 'smallmain18', url: 'https://raw.githubusercontent.com/smallmain/moontv-aggr-config/main/full-plus18.json' },
  { name: 'dalong', url: 'https://raw.githubusercontent.com/DaLongZhuaZi/moontv-config/main/config.json' },
]

const argv = process.argv.slice(2)
const KEYWORD = argv.find((a) => !a.startsWith('--')) || '斗罗大陆'
const DRY_RUN = argv.includes('--dry-run')
const VERBOSE = argv.includes('--verbose')

const readJSON = (p, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (e) {
    return fallback
  }
}
const { atomicWriteFileSync } = require('./lib/core')
const writeJSON = (p, obj) => atomicWriteFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')

// ---------- 探活 ----------
function sepOf(api) {
  return api.includes('?') ? '&' : '?'
}

async function probe(entry) {
  const base = cleanApi(entry.api)
  const sep = sepOf(base)
  // 客户端（LunaTV/MoonTV）拉列表通常是 ?ac=videolist，优先按这个口径测
  const candidates = [base + sep + 'ac=videolist', base]
  let best = null
  let lastReason = '未知'

  for (const url of candidates) {
    const r = await fetchRaw(url, { timeout: TIMEOUT })
    if (!r.ok) {
      lastReason = r.reason || 'ERR'
      continue
    }
    if (r.status !== 200) {
      lastReason = 'HTTP ' + r.status
      continue
    }
    const j = parseJSON(r.body)
    if (!j) {
      lastReason = '非 JSON'
      continue
    }
    const list = Array.isArray(j.list) ? j.list : Array.isArray(j.data) ? j.data : null
    if (!list) {
      lastReason = '无 list 字段'
      continue
    }
    if (list.length === 0) {
      lastReason = 'list 为空'
      continue // 空列表等于没内容，不能算活
    }
    best = { ok: true, ms: r.ms, count: list.length, insecure: !!r.insecure, url }
    break
  }

  if (!best) return { ok: false, reason: lastReason }

  // 搜索能力（不作为存活判据，只作为能力标记）
  let searchOk = false
  let searchReason = '-'
  const s = await fetchRaw(base + sep + 'wd=' + encodeURIComponent(KEYWORD), { timeout: TIMEOUT })
  if (!s.ok) searchReason = s.reason || 'ERR'
  else if (s.status !== 200) searchReason = 'HTTP ' + s.status
  else {
    const sj = parseJSON(s.body)
    if (!sj) searchReason = '非 JSON'
    else if (!Array.isArray(sj.list)) searchReason = '无 list'
    else if (sj.list.length === 0) searchReason = '无结果'
    else searchOk = true
  }

  return { ...best, searchOk, searchReason }
}

// ---------- 收集候选 ----------
async function collect() {
  const merged = new Map() // norm -> {name, api, detail, from:Set}
  let rawCount = 0

  const push = (srcName, list) => {
    let n = 0
    for (const [k, v] of Object.entries(list || {})) {
      if (!v || !v.api || v.disabled || v._comment) continue
      const api = cleanApi(v.api)
      const key = norm(api)
      if (!key) continue
      rawCount++
      n++
      const exist = merged.get(key)
      if (exist) {
        exist.from.add(srcName)
        // 名字优先保留不带 🔞/AV- 前缀的展示名
        if (isAdultName(exist.name, key) && !isAdultName(v.name, key)) exist.name = String(v.name || k)
      } else {
        merged.set(key, {
          key,
          name: String(v.name || k),
          api,
          detail: v.detail || '',
          from: new Set([srcName]),
        })
      }
    }
    return n
  }

  // 源池（历史，优先级最高：保住人工维护过的名字/detail）
  const poolData = readJSON(POOL_PATH, { sources: {} })
  const poolSources = poolData.sources || {}
  for (const [key, v] of Object.entries(poolSources)) {
    if (!v || !v.api) continue
    merged.set(key, {
      key,
      name: v.name,
      api: cleanApi(v.api),
      detail: v.detail || '',
      from: new Set(['pool']),
    })
  }
  console.log(`   源池        ${Object.keys(poolSources).length} 条`)

  // 本地清单（当前对外发布的）
  const local = readJSON(CONFIG_PATH, null)
  if (local && local.api_site) console.log(`   本地清单    ${push('local', local.api_site)} 条`)

  // 上游
  // P1-9：至少要有 2 个上游成功贡献数据；否则即使本地清单有内容也不写文件，
  // 防止上游集体挂掉时把「本地 + 单一上游」误当成健康结果发布出去。
  let upstreamOk = 0
  for (const up of UPSTREAMS) {
    const r = await fetchRaw(up.url, { timeout: 20000 })
    if (!r.ok || r.status !== 200) {
      console.log(`   ${up.name.padEnd(11)} 拉取失败（${r.reason || r.status}）`)
      continue
    }
    const cfg = parseJSON(r.body)
    if (!cfg || (!cfg.api_site && !cfg.sites)) {
      console.log(`   ${up.name.padEnd(11)} 无 api_site`)
      continue
    }
    const list = cfg.api_site || cfg.sites
    console.log(`   ${up.name.padEnd(11)} 贡献 ${push(up.name, list)} 条`)
    upstreamOk++
  }
  if (upstreamOk < 2) {
    throw new Error(`上游健康门禁失败：仅 ${upstreamOk}/${UPSTREAMS.length} 个上游成功贡献数据，本轮不写文件`)
  }

  console.log(`汇总 ${rawCount} 条 → 去重后 ${merged.size} 个唯一源`)
  return { entries: [...merged.values()], poolSources, upstreamOk }
}

// ---------- 主流程 ----------
;(async () => {
  console.log('⏳ 收集候选源...')
  const { entries, poolSources, upstreamOk } = await collect()

  console.log(`⏳ 探活 ${entries.length} 个源（并发 ${CONCURRENCY}，搜索关键字「${KEYWORD}」）...`)
  const t0 = Date.now()
  const results = await pool(entries, CONCURRENCY, probe)
  console.log(`   探活耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)

  const prev = readJSON(CONFIG_PATH, { api_site: {} })
  const prevAlive = Object.keys(prev.api_site || {}).length

  // 更新源池
  const nextPool = {}
  let alive = []
  const dropped = []

  entries.forEach((e, i) => {
    const r = results[i] || { ok: false, reason: '未测' }
    const old = poolSources[e.key] || {}
    const oks = (old.oks || 0) + (r.ok ? 1 : 0)
    const fails = r.ok ? 0 : (old.fails || 0) + 1

    nextPool[e.key] = {
      name: e.name,
      api: e.api,
      detail: e.detail || '',
      oks,
      fails,
      last_ms: r.ok ? r.ms : old.last_ms || 0,
      last_ok: r.ok ? new Date().toISOString() : old.last_ok || null,
      last_reason: r.ok ? null : r.reason || 'ERR',
      search_ok: r.ok ? !!r.searchOk : old.search_ok || false,
      tls_insecure: r.ok ? !!r.insecure : old.tls_insecure || false,
    }

    // 存活判定：有历史成功的源容忍连续 2 次抖动；新源必须本次通过
    const keep = r.ok || (oks > 0 && fails < DROP_AFTER_FAILS)
    if (keep) alive.push({ ...e, ms: r.ok ? r.ms : old.last_ms || 0, ok: r.ok })
    else dropped.push({ name: e.name, reason: r.reason })
  })

  // 同名去重：保留延迟最低的那个（同源换域名的情况很常见）
  const byName = new Map()
  for (const s of alive) {
    const nk = dedupeNameKey(s.name)
    if (!nk) continue
    const cur = byName.get(nk)
    if (!cur) byName.set(nk, s)
    else {
      const better = (s.ms || 1e9) < (cur.ms || 1e9) ? s : cur
      const worse = better === s ? cur : s
      if (VERBOSE) console.log(`   同名合并：${worse.name} ${hostOf(worse.api)} → 保留 ${better.name}`)
      byName.set(nk, better)
    }
  }
  alive = [...byName.values()]

  // ---------- 健康门禁 ----------
  const minRequired = Math.max(MIN_ALIVE_ABS, Math.ceil(prevAlive * MIN_ALIVE_RATIO))
  console.log(`探活完成：可用 ${alive.length}，剔除 ${dropped.length}（门禁下限 ${minRequired}，上次 ${prevAlive}）`)
  if (dropped.length) console.log('剔除样例:', dropped.slice(0, 8).map((d) => `${d.name}(${d.reason})`).join('、'))

  if (alive.length < minRequired) {
    console.error(`\n❌ 健康门禁触发：可用源 ${alive.length} < 下限 ${minRequired}`)
    console.error('   本轮不写文件、不改清单，CI 会以此失败并开单提醒。')
    process.exit(1)
  }

  // ---------- 成人清单 ----------
  const adultSet = new Set(readJSON(ADULT_PATH, { adult: [] }).adult || [])
  const before = adultSet.size
  for (const [key, v] of Object.entries(nextPool)) {
    if (isAdultName(v.name, key)) adultSet.add(key)
  }
  const adult = [...adultSet].sort()
  console.log(`成人清单：${before} → ${adult.length} 条`)

  // ---------- 写文件 ----------
  const api_site = {}
  alive.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  for (const s of alive) {
    api_site[s.key] = { name: s.name, api: s.api, detail: s.detail || '' }
  }
  // P1-9：把上游成功数写进清单，让 build_variants 能带进 meta.json 供 /health 观察
  const out = { cache_time: 7200, upstream_ok: upstreamOk, api_site }

  if (DRY_RUN) {
    console.log(`\n[--dry-run] 不写文件。可用 ${alive.length} 源，成人 ${adult.length} 条。`)
    return
  }

  writeJSON(CONFIG_PATH, out)
  writeJSON(POOL_PATH, { updated: new Date().toISOString(), sources: nextPool })
  writeJSON(ADULT_PATH, { updated: new Date().toISOString(), adult })
  console.log(`✅ 已写入 ${path.basename(CONFIG_PATH)}（${alive.length} 源）、sources-pool.json（${entries.length} 条历史）、adult.json（${adult.length} 条）`)
})().catch((e) => {
  console.error('❌ aggregate 失败:', e && e.stack ? e.stack : e)
  process.exit(1)
})

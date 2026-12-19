// check_api.js —— 逐源探活 + 搜索能力检测，产出 report.md / report-stats.json / report-history.json
//
// 相比旧版：
//  1. 历史数据搬到 report-history.json，report.md 只留表格（原来 480KB 是历史 JSON 撑的）
//  2. 记录每次检测的延迟，供排序与前端参考
//  3. 额外产出 report-stats.json，update_readme.js 直接读它，不再用正则解析 Markdown 表格
const fs = require('fs')
const path = require('path')
const axios = require('axios')
const { atomicWriteFileSync } = require('./lib/core')

const CONFIG_PATH = path.join(__dirname, 'LunaTV-config.json')
const REPORT_PATH = path.join(__dirname, 'report.md')
const STATS_PATH = path.join(__dirname, 'report-stats.json')
const HISTORY_PATH = path.join(__dirname, 'report-history.json')

const MAX_DAYS = 30
const WARN_STREAK = 3
const SEARCH_KEYWORD = process.argv[2] || '斗罗大陆'
const TIMEOUT_MS = 10000
const CONCURRENT_LIMIT = 10
const MAX_RETRY = 2
const RETRY_DELAY_MS = 500

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('❌ 配置文件不存在:', CONFIG_PATH)
  process.exit(1)
}
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'))
const apiEntries = Object.values(config.api_site).map((s) => ({
  name: s.name,
  api: s.api,
  detail: s.detail || '-',
  disabled: !!s.disabled,
}))

// 历史：优先新文件，兼容旧的 report.md 内嵌 JSON
let history = []
if (fs.existsSync(HISTORY_PATH)) {
  try {
    history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf-8'))
  } catch (e) {
    history = []
  }
} else if (fs.existsSync(REPORT_PATH)) {
  const old = fs.readFileSync(REPORT_PATH, 'utf-8')
  const m = old.match(/```json\n([\s\S]+?)\n```/)
  if (m) {
    try {
      history = JSON.parse(m[1])
    } catch (e) {}
  }
}

const nowCST = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' CST'
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

async function probeOnce(api, ok) {
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    const started = Date.now()
    try {
      const res = await axios.get(api, { timeout: TIMEOUT_MS })
      // P1-6b：与 aggregate.js 探活口径统一——必须 200 + 合法 JSON 对象 + 非空 list。
      // 旧逻辑只判 status===200，把返回 200 的错误页/空数据记成可用，README 与 /health 失真。
      const data = res.data
      const hasList = data && typeof data === 'object' && Array.isArray(data.list) && data.list.length > 0
      return {
        ok: res.status === 200 && hasList,
        ms: Date.now() - started,
        status: res.status,
        body: data,
      }
    } catch (e) {
      if (attempt < MAX_RETRY) await delay(RETRY_DELAY_MS)
      else return { ok: false, ms: Date.now() - started, status: (e.response && e.response.status) || 0 }
    }
  }
}

async function testSearch(api, keyword) {
  const sep = api.includes('?') ? '&' : '?'
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const res = await axios.get(`${api}${sep}wd=${encodeURIComponent(keyword)}`, { timeout: TIMEOUT_MS })
      if (res.status !== 200 || !res.data || typeof res.data !== 'object') return '❌'
      const list = res.data.list || []
      if (!list.length) return '无结果'
      return list.some((item) => JSON.stringify(item).includes(keyword)) ? '✅' : '不匹配'
    } catch (e) {
      if (attempt < MAX_RETRY) await delay(RETRY_DELAY_MS)
      else return '❌'
    }
  }
  return '❌'
}

const queueRun = (tasks, limit) => {
  let index = 0
  let active = 0
  const results = []
  return new Promise((resolve) => {
    const next = () => {
      while (active < limit && index < tasks.length) {
        const i = index++
        active++
        tasks[i]()
          .then((res) => (results[i] = res))
          .catch((err) => (results[i] = { error: String(err) }))
          .finally(() => {
            active--
            next()
          })
      }
      if (index >= tasks.length && active === 0) resolve(results)
    }
    next()
  })
}

;(async () => {
  console.log('⏳ 检测 API 与搜索能力（并发 ' + CONCURRENT_LIMIT + '）...')

  const tasks = apiEntries.map(({ name, api, disabled }) => async () => {
    if (disabled) return { name, api, disabled, success: false, ms: 0, searchStatus: '无法搜索' }
    const r = await probeOnce(api, true)
    const searchStatus = r.ok ? await testSearch(api, SEARCH_KEYWORD) : '❌'
    return { name, api, disabled, success: r.ok, ms: r.ms, status: r.status, searchStatus }
  })

  const todayResults = await queueRun(tasks, CONCURRENT_LIMIT)

  // 历史滚动：同一天只留最后一次
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  history = history.filter((d) => d.date !== today)
  history.push({ date: today, keyword: SEARCH_KEYWORD, results: todayResults })
  // P1-6：按「自然日」裁剪而非按条数。旧逻辑 slice(-30) 在缺测月份会把
  // 相隔半年的 30 条拼成「30 天历史」，成功率把不同日期混算，无法真正追溯。
  const cutoff = new Date(Date.now() - MAX_DAYS * 24 * 3600 * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10)
  history = history.filter((d) => d.date >= cutoff)

  // 统计
  const stats = []
  for (const { name, api, detail, disabled } of apiEntries) {
    const st = { name, api, detail, disabled, ok: 0, fail: 0, fail_streak: 0, successRate: '-', trend: '', searchStatus: '-', ms: 0, status: '❌' }
    for (const day of history) {
      // P1-6：只统计与本次搜索关键字同口径的历史记录，避免「你好」与「斗罗大陆」混算。
      if (day.keyword && day.keyword !== SEARCH_KEYWORD) continue
      const rec = day.results.find((x) => x.api === api)
      if (!rec) continue
      if (rec.success) st.ok++
      else st.fail++
    }
    let streak = 0
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].keyword && history[i].keyword !== SEARCH_KEYWORD) continue
      const rec = history[i].results.find((x) => x.api === api)
      if (!rec) continue
      if (rec.success) break
      streak++
    }
    st.fail_streak = streak
    const total = st.ok + st.fail
    st.successRate = total > 0 ? ((st.ok / total) * 100).toFixed(1) + '%' : '-'
    st.trend = history.filter((d) => !d.keyword || d.keyword === SEARCH_KEYWORD).slice(-7).map((day) => {
      const r = day.results.find((x) => x.api === api)
      return r ? (r.success ? '✅' : '❌') : '-'
    }).join('')
    const latest = todayResults.find((x) => x.api === api)
    if (latest) {
      st.searchStatus = latest.searchStatus
      st.ms = latest.ms || 0
    }
    if (disabled) st.status = '🚫'
    else if (streak >= WARN_STREAK) st.status = '🚨'
    else if (latest && latest.success) st.status = '✅'
    stats.push(st)
  }

  const alive = stats.filter((s) => s.status === '✅').length
  const summary = {
    generatedAt: new Date().toISOString(),
    generatedAtCST: nowCST,
    keyword: SEARCH_KEYWORD,
    total: stats.length,
    alive,
    dead: stats.length - alive,
    avgRate: stats.length ? (stats.reduce((a, s) => a + parseFloat(s.successRate || 0), 0) / stats.length).toFixed(1) : '0',
    avgMs: alive ? Math.round(stats.filter((s) => s.status === '✅').reduce((a, s) => a + s.ms, 0) / alive) : 0,
    days: history.length,
  }

  // report.md：只放表格
  const order = { '🚨': 1, '❌': 2, '✅': 3, '🚫': 4 }
  const sorted = [...stats].sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name, 'zh-CN'))
  let md = `# 源接口健康检测报告\n\n`
  md += `最近更新时间：${nowCST} ｜ 检测关键词：${SEARCH_KEYWORD}\n\n`
  md += `**总源数:** ${summary.total} ｜ **本次可用:** ${summary.alive} ｜ **平均可用率:** ${summary.avgRate}% ｜ **平均延迟:** ${summary.avgMs}ms\n\n`
  md += `> 口径说明：「本次可用 / 平均可用率」只统计 API 探活连通（status=200 且返回非空 list），**不含搜索命中质量**；搜索能力请看「搜索」列（近 ${MAX_DAYS} 天同关键词「${SEARCH_KEYWORD}」口径）。\n\n`
  md += '| 状态 | 资源名称 | 地址 | API | 搜索 | 延迟 | 成功 | 失败 | 成功率 | 最近7天 |\n'
  md += '|------|---------|-----|-----|------|-----:|-----:|-----:|-------:|---------|\n'
  for (const s of sorted) {
    const detailLink = s.detail.startsWith('http') ? `[Link](${s.detail})` : s.detail
    md += `| ${s.status} | ${s.name} | ${detailLink} | [Link](${s.api}) | ${s.searchStatus} | ${s.ms}ms | ${s.ok} | ${s.fail} | ${s.successRate} | ${s.trend} |\n`
  }
  md += `\n> 历史检测数据见 [report-history.json](./report-history.json)（保留最近 ${MAX_DAYS} 个自然日，按检测关键词分口径统计）\n`

  atomicWriteFileSync(REPORT_PATH, md, 'utf-8')
  atomicWriteFileSync(HISTORY_PATH, JSON.stringify(history), 'utf-8')
  atomicWriteFileSync(STATS_PATH, JSON.stringify({ summary, stats }, null, 2) + '\n', 'utf-8')
  console.log(`📄 报告已生成：${path.basename(REPORT_PATH)} / ${path.basename(STATS_PATH)} / ${path.basename(HISTORY_PATH)}`)
  console.log(`   可用 ${summary.alive}/${summary.total}，平均延迟 ${summary.avgMs}ms`)
})().catch((e) => {
  console.error('❌ check_api 失败:', e && e.stack ? e.stack : e)
  process.exit(1)
})

// update_readme.js —— 把 report-stats.json 的摘要写进 README.md（只放摘要 + Top 15，全量看 report.md）
const fs = require('fs')
const path = require('path')

const STATS_PATH = path.join(__dirname, 'report-stats.json')
const README_PATH = path.join(__dirname, 'README.md')
const START = '<!-- API_TABLE_START -->'
const END = '<!-- API_TABLE_END -->'

if (!fs.existsSync(STATS_PATH)) {
  console.error('❌ report-stats.json 不存在，请先运行 check_api.js')
  process.exit(1)
}
const { summary, stats } = JSON.parse(fs.readFileSync(STATS_PATH, 'utf-8'))

const alive = stats.filter((s) => s.status === '✅')
const fastest = [...alive].sort((a, b) => a.ms - b.ms).slice(0, 15)

let block = `## API 状态（最近更新：${summary.generatedAtCST}）\n\n`
block += `- 总源数：${summary.total}\n`
block += `- 本次可用：${summary.alive}\n`
block += `- 本次失败：${summary.dead}\n`
block += `- 平均可用率：${summary.avgRate}%（最近 ${summary.days} 天）\n`
block += `- 平均延迟：${summary.avgMs}ms\n`
block += `- 检测关键词：${summary.keyword}\n\n`
block += `> 完整逐源报告见 [report.md](./report.md)，历史数据见 [report-history.json](./report-history.json)。\n\n`
block += `<div style="font-size: 12px;">\n\n`
block += START + '\n'
block += '| 资源名称 | 状态 | 延迟 | 搜索 | 可用率 |\n'
block += '|---------|------|-----:|------|-------:|\n'
for (const s of fastest) {
  block += `| ${s.name} | ${s.status} | ${s.ms}ms | ${s.searchStatus} | ${s.successRate} |\n`
}
block += END

let readme = fs.existsSync(README_PATH) ? fs.readFileSync(README_PATH, 'utf-8') : '# LunaTV-config\n'

// README 全文是 CRLF（Windows 习惯，也是这仓库的历史格式）。区块拼的是 LF，
// 直接塞进去会在 CRLF 正文里留一堆孤立 LF —— 编辑器看着正常，diff 里全是噪音。
// 所以按原文的行尾风格把区块转一遍再落地。
const crlf = readme.includes('\r\n')
if (crlf) block = block.replace(/\r?\n/g, '\r\n')

if (readme.includes(START) && readme.includes(END)) {
  readme = readme.replace(new RegExp(`## API 状态（最近更新：[^\\r\\n]+）[\\s\\S]*?${END}`), block)
  if (!readme.includes(block)) {
    readme = readme.replace(new RegExp(`${START}[\\s\\S]*?${END}`), block.slice(block.indexOf(START)))
  }
  console.log('✅ README.md 状态区块已更新')
} else {
  const sep = crlf ? '\r\n' : '\n'
  readme += `${sep}${sep}${block}${sep}`
  console.log('⚠️ README.md 未找到标记位，已追加到末尾')
}
fs.writeFileSync(README_PATH, readme, 'utf-8')
console.log(`   可用 ${summary.alive}/${summary.total}，Top15 已写入（平均延迟 ${summary.avgMs}ms）`)

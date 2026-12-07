// update_readme_live.js —— 把 live-meta.json 的快照写进 README 的直播小节
//
// 只改标记位之间的内容（<!-- LIVE_STATS_START --> … <!-- LIVE_STATS_END -->），
// 其余一个字不动。README 是 CRLF，写回时按原文风格转换。
const fs = require('fs')
const path = require('path')

const META_PATH = path.join(__dirname, 'live-meta.json')
const README_PATH = path.join(__dirname, 'README.md')
const START = '<!-- LIVE_STATS_START -->'
const END = '<!-- LIVE_STATS_END -->'

if (!fs.existsSync(META_PATH)) {
  console.error('❌ live-meta.json 不存在，请先运行 aggregate_live.js')
  process.exit(1)
}
const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'))
const c = meta.counts || {}
if (!c.channels) {
  console.error('❌ live-meta.json 里没有频道数，拒绝改写 README')
  process.exit(1)
}

const kb = (n) => `${Math.round((n || 0) / 1024)}KB`
const upOk = (meta.sources || []).filter((s) => s.ok).length
const upAll = (meta.sources || []).length

let block = `${START}\n`
block += `当前快照：**${c.channels} 个频道 / ${c.groups} 个分组**，`
block += `播放列表 ${kb(c.m3u)}（gzip 后 ${kb(c.m3uGz)}），`
block += `TXT ${kb(c.txt)}。\n\n`
block += `生成于 ${meta.generatedAtCST || '-'}，上游 ${upOk}/${upAll} 可用。\n`
block += END

let readme = fs.readFileSync(README_PATH, 'utf-8')
const crlf = readme.includes('\r\n')
const out = crlf ? block.replace(/\r?\n/g, '\r\n') : block

if (!readme.includes(START) || !readme.includes(END)) {
  console.error(`❌ README.md 里没找到 ${START} / ${END} 标记位，未改动`)
  process.exit(1)
}

readme = readme.replace(new RegExp(`${START}[\\s\\S]*?${END}`), () => out)
fs.writeFileSync(README_PATH, readme, 'utf-8')

console.log(`✅ README 直播快照已更新：${c.channels} 个频道 / ${c.groups} 个分组（${kb(c.m3u)}，上游 ${upOk}/${upAll}）`)
// lib/live.js —— 直播源（IPTV）：解析 m3u、清洗频道名、去重、分组归类、输出 m3u / txt
//
// 直播源和短剧清单、书源都不是一类东西：它是**播放列表**（EXTINF + URL），
// 一个频道常有多个可用地址（不同上游各测各的），播放器里最忌讳同一频道出现好几遍。
// 所以这里的口径是：**按频道名全局去重，同一频道只留一个最优地址**。

// 名字里带这些的一律不是真频道（上游常塞更新时间、提示语、失效公告）
const BOGUS_NAME_RE =
  /更新时间|最后更新|更新于|失效|失效源|测试|请勿|欢迎|广告|公告|备用|^#|^\s*$|^\d{4}[-/年.]\d{1,2}|^https?:|\.m3u8?$/i

// 成人频道过滤（直播列表默认干净版，不单开分档）
// 词表与聚合/书源管线共用，防止成人频道漏进干净版
const { ADULT_NAME_RE: ADULT_LIVE_RE } = require('./adult-terms')

const PROVINCES = [
  '北京', '上海', '天津', '重庆', '河北', '山西', '辽宁', '吉林', '黑龙江',
  '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南',
  '广东', '广西', '海南', '四川', '贵州', '云南', '西藏', '陕西', '甘肃',
  '青海', '宁夏', '新疆', '内蒙古', '香港', '澳门', '台湾',
]

// 分组排序：央视、卫视在前，其余按固定顺序，最后是未归类
const GROUP_ORDER = ['央视', '卫视', '港澳台', ...PROVINCES, '电影', '体育', '纪录', '少儿', '剧集', '教育', '音乐', '地方', '其他']

// 去掉 emoji / 装饰符 / 变体选择符，只留文字（分组名里 ☘️📺 之类的装饰很花）
function stripDecor(s) {
  return String(s == null ? '' : s)
    .replace(/[\uFE00-\uFE0F\u200D]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}]/gu, '')
    .replace(/[\u2600-\u27BF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// 频道名归一化：用于去重。emoji、空格、标点全去掉，大小写归一
function normName(name) {
  return stripDecor(name)
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
}

// 画质词：同一频道常以「湖南卫视 / 湖南卫视4K / 湖南卫视高清备用」反复出现，
// 播放器里就是好几个重复频道。去重键要把这些尾巴剥掉，只留主干。
// 画质词 + 其后的「-2」「-3」备份序号：咪咕视频4K-2 / 湖南卫视高清-3
const QUALITY_TAIL_RE = /(超高清|高清|超清|标清|蓝光|8k|4k|uhd|fhd|hd|sd|backup|备用源|备用|测试)(-?\d+)?$/i

// 去重键 = 主干名（画质/备用尾巴剥掉）
// 但「CCTV4K」这类名字里画质本身就是频道身份（官方就叫 CCTV-4K 超高清），
// 剥掉会与别的 cctv 撞车，所以剥完必须还剩「中文结尾」或「cctv+数字」才认。
function dedupKey(name) {
  // 先摘掉 (720p) / [Geo-blocked] / [Not 24/7] 这类附加标签——同一个台的不同画质源
  const cleaned = stripDecor(name).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
  const raw = cleaned.toLowerCase()
  const base = raw.replace(/[^\u4e00-\u9fa5a-z0-9]+/g, '')
  const stripped = base.replace(QUALITY_TAIL_RE, '')
  if (!stripped || stripped === base) return normalizeCctv(base)
  if (/[\u4e00-\u9fa5]$/.test(stripped) || /^cctv\d+$/.test(stripped)) return normalizeCctv(stripped)
  return normalizeCctv(base)
}

// CCTV-1 综合 与 CCTV-1 是同一个台，主干说明「综合」并入主干
function normalizeCctv(base) {
  return base.replace(/^(cctv\d+)(综合|高清|超高清|标清)$/, '$1')
}

// 画质排序：越高越好，同频道里优先留高清
function qualityScore(name) {
  const n = String(name || '').toLowerCase()
  if (/8k/.test(n)) return 9
  if (/4k|uhd/.test(n)) return 8
  if (/超清/.test(n)) return 7
  if (/高清|fhd|蓝光/.test(n)) return 6
  if (/hd/.test(n)) return 5
  if (/标清|sd/.test(n)) return 3
  if (/backup|备用|测试/.test(n)) return -5
  return 4
}

function isHttpUrl(u) {
  return /^https?:\/\/[^\s]+$/i.test(String(u || '').trim())
}

// 解析一行 EXTINF：取属性 + 逗号后的标题（属性值里可能有逗号，得跳过引号内的）
function parseExtinf(line) {
  const attrs = {}
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g
  let m
  while ((m = re.exec(line))) attrs[m[1].toLowerCase()] = m[2]

  let inQuote = false
  let lastComma = -1
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') inQuote = !inQuote
    else if (c === ',' && !inQuote) lastComma = i
  }
  const title = lastComma >= 0 ? line.slice(lastComma + 1).trim() : ''
  return { attrs, title }
}

// 解析 m3u / m3u8 文本 → [{name, url, group, logo, tvgId}]
// 允许 EXTINF 与 URL 之间夹着 #EXTVLCOPT / #EXTHTTP 之类的行
function parseM3U(text, sourceName) {
  const out = []
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  let pending = null
  let pendingGroup = ''

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    if (line.startsWith('#EXTINF')) {
      const { attrs, title } = parseExtinf(line)
      pending = { attrs, title }
      pendingGroup = ''
      continue
    }
    if (line.startsWith('#EXTGRP')) {
      if (pending) pendingGroup = line.slice(line.indexOf(':') + 1).trim()
      continue
    }
    if (line.startsWith('#')) continue

    if (pending && isHttpUrl(line)) {
      const name = stripDecor(pending.title || pending.attrs['tvg-name'] || '')
      out.push({
        name,
        url: line,
        group: stripDecor(pending.attrs['group-title'] || pendingGroup || ''),
        logo: String(pending.attrs['tvg-logo'] || '').trim(),
        tvgId: String(pending.attrs['tvg-id'] || '').trim(),
        source: sourceName || '',
      })
    }
    pending = null
    pendingGroup = ''
  }
  return out
}

// 频道名里死链清理判据：太长的、带空格的调试名、纯数字/符号
function isBogusName(name) {
  const n = stripDecor(name)
  if (!n) return true
  if (n.length > 40) return true
  if (BOGUS_NAME_RE.test(n)) return true
  if (!/[\u4e00-\u9fa5a-zA-Z]/.test(n)) return true
  return false
}

function isAdultLive(ch) {
  return ADULT_LIVE_RE.test(String(ch.group || '') + ' ' + String(ch.name || ''))
}

// 分组归类：把各上游五花八门的分组名（☘️浙江频道 / 河南 / 咪咕央视 …）收敛到固定几档。
// 顺序是「频道名优先，分组名兜底」：上游的分组名经常是整包平台名（咪咕央视、央视频道），
// 里面混着大量非央视频道，直接信分组会把「大湾区卫视」归进央视。
function canonGroup(ch) {
  const name = normName(ch.name)
  const raw = normName(ch.group)

  const pick = (n, g) => (n && n.test(normName(ch.name)) ? true : g && g.test(raw) ? true : false)

  if (/^cctv\d|^cgtn|cctv|央视/.test(name)) return '央视'
  if (pick(/卫视/, /卫视/)) return '卫视'
  if (pick(/港澳台|香港|澳门|台湾/, /港澳台|香港|澳门|台湾/)) return '港澳台'
  if (pick(/春晚|剧集|剧场|电视剧|连续剧/, /剧集|剧场|电视剧|连续剧|春晚/)) return '剧集'
  if (pick(/电影|影院|影视/, /电影|影院|影视/)) return '电影'
  if (pick(/体育|赛事|足球|篮球|网球|台球|竞技/, /体育|赛事|球/)) return '体育'
  if (pick(/纪录|纪实|科教/, /纪录|纪实/)) return '纪录'
  if (pick(/少儿|儿童|动画|亲子/, /少儿|儿童|动画|亲子/)) return '少儿'
  if (pick(/教育|课堂|学堂|年级/, /教育|科教|学堂|课堂|年级/)) return '教育'
  if (pick(/音乐|mtv|歌曲|演唱会/, /音乐|mtv|歌曲/)) return '音乐'

  const p1 = PROVINCES.find((p) => name.includes(normName(p)))
  if (p1) return p1
  const p2 = PROVINCES.find((p) => raw.includes(normName(p)))
  if (p2) return p2
  if (/地方/.test(raw)) return '地方'
  return '其他'
}

// 地址评分：https 优先、域名优先于裸 IP、上游越靠前越优先，其余靠首见顺序
// 直播源大多失效得快，单个频道留多个地址意义有限，这里只选一条最可信的
function urlScore(ch, priority) {
  let s = 0
  if (/^https:/i.test(ch.url)) s += 20
  try {
    const h = new URL(ch.url).hostname
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(h)) s += 6 // 域名比裸 IP 更稳定
    if (/\.(m3u8|m3u)$/i.test(new URL(ch.url).pathname)) s += 2
  } catch (e) {}
  if (/auth=test|ceshi|test\d/i.test(ch.url)) s -= 10 // 上游自带的测试令牌，通常很快失效
  s += (priority || 0) * 2
  return s
}

// 合并多个上游：按频道名去重，保留评分最高的地址；输出按分组排序
function buildLive(packs, opts = {}) {
  const srcWeights = opts.weights || {}
  const channels = []
  const report = []
  let input = 0
  let bad = 0
  let adult = 0
  let dup = 0

  for (const pack of packs || []) {
    const list = parseM3U(pack.text, pack.name)
    report.push({ name: pack.name, ok: true, parsed: list.length })
    input += list.length
    for (const ch of list) {
      if (!ch.name || isBogusName(ch.name) || !isHttpUrl(ch.url)) {
        bad++
        continue
      }
      if (isAdultLive(ch)) {
        adult++
        continue
      }
      channels.push(ch)
    }
  }

  const byName = new Map()
  const score = (ch) => qualityScore(ch.name) * 100 + urlScore(ch, srcWeights[ch.source])
  for (const ch of channels) {
    const key = dedupKey(ch.name)
    if (!key) {
      bad++
      continue
    }
    const prev = byName.get(key)
    if (!prev) {
      byName.set(key, ch)
      continue
    }
    dup++
    const curScore = score(ch)
    const prevScore = score(prev)
    if (curScore > prevScore) byName.set(key, ch)
    else if (curScore === prevScore && ch.name.length < prev.name.length) byName.set(key, ch)
  }

  const unique = [...byName.values()].map((ch) => ({ ...ch, group: canonGroup(ch) }))
  const gRank = (g) => {
    const i = GROUP_ORDER.indexOf(g)
    return i < 0 ? GROUP_ORDER.length : i
  }
  unique.sort(
    (a, b) =>
      gRank(a.group) - gRank(b.group) ||
      a.group.localeCompare(b.group, 'zh-CN') ||
      a.name.localeCompare(b.name, 'zh-CN')
  )

  const groups = []
  for (const ch of unique) if (!groups.includes(ch.group)) groups.push(ch.group)

  return {
    channels: unique,
    groups,
    stats: { input, bad, adult, dup, channels: unique.length, groups: groups.length, upstreams: report },
  }
}

function esc(s) {
  return String(s == null ? '' : s).replace(/"/g, "'").replace(/\r?\n/g, ' ').trim()
}

// 输出 m3u（TVBox / MoonTVPlus / 大部分播放器都认）
function toM3U(channels) {
  const lines = ['#EXTM3U']
  for (const ch of channels) {
    const attrs = [`tvg-name="${esc(ch.name)}"`]
    if (ch.tvgId) attrs.push(`tvg-id="${esc(ch.tvgId)}"`)
    if (ch.logo) attrs.push(`tvg-logo="${esc(ch.logo)}"`)
    attrs.push(`group-title="${esc(ch.group)}"`)
    lines.push(`#EXTINF:-1 ${attrs.join(' ')},${esc(ch.name)}`)
    lines.push(ch.url)
  }
  return lines.join('\n') + '\n'
}

// 输出 txt（TVBox 直播源经典格式：分组名,#genre# 起头，然后 名称,地址）
function toTXT(channels) {
  const lines = []
  let lastGroup = null
  for (const ch of channels) {
    if (ch.group !== lastGroup) {
      lines.push(`${ch.group},#genre#`)
      lastGroup = ch.group
    }
    // 名称里不能再有逗号，否则会被解析成「名称,地址」错位
    lines.push(`${esc(ch.name).replace(/,/g, ' ')},${ch.url}`)
  }
  return lines.join('\n') + '\n'
}

module.exports = {
  stripDecor,
  normName,
  dedupKey,
  qualityScore,
  parseExtinf,
  parseM3U,
  isBogusName,
  isAdultLive,
  canonGroup,
  urlScore,
  buildLive,
  toM3U,
  toTXT,
  PROVINCES,
  GROUP_ORDER,
}

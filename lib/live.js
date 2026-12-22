// lib/live.js —— 直播源（IPTV）：解析 m3u、清洗频道名、去重、分组归类、输出 m3u / txt
//
// 直播源和短剧清单、书源都不是一类东西：它是**播放列表**（EXTINF + URL），
// 一个频道常有多个可用地址（不同上游各测各的），播放器里最忌讳同一频道出现好几遍。
// 所以这里的口径是：**按频道名全局去重，同一频道只留一个最优地址**。
const net = require('net')

// 名字里带这些的一律不是真频道（上游常塞更新时间、提示语、失效公告）
const BOGUS_NAME_RE =
  /更新时间|最后更新|更新于|失效|失效源|测试|请勿|欢迎|广告|公告|备用|^#|^\s*$|^\d{4}[-/年.]\d{1,2}|^https?:|\.m3u8?$/i

// 成人频道过滤（直播列表默认干净版，不单开分档）
// 词表与聚合/书源管线共用，防止成人频道漏进干净版
const { ADULT_NAME_RE: ADULT_LIVE_RE } = require('./adult-terms')

// 国内不可看 / 境外锁区频道过滤（此类频道的流多受地区授权限制，国内播放会黑屏或反复换源）
// 口径分层，按「显式标记 → 明确境外频道名 → 境外平台源站」三层判，均为可复现的字面特征，
// 不做 IP 归属猜测；港澳台本地台、CCTV-4 中文国际、上海外语等国内可看频道不误伤。
//
// 1) 上游明写锁区 / 海外专属 / 海外版（iptv-org 的 [Geo-blocked]，suxuang 的 CCTV4美洲/北美版 等）
const GEO_BLOCKED_RE =
  /\[geo-blocked\]|锁区|地区限制|地区受限|仅限海外|海外限定|海外专属|海外版|非大陆|仅海外|中国大陆不可|国内不可|北美版|美洲版|欧洲版|澳洲版|cctv-?4(美洲|欧洲|北美|澳洲)/i

// 2) 明确的境外/国际频道（不含中文国际、港澳台本地台、国内省级国际频道）
const OVERSEAS_NAME_RE = new RegExp(
  '(?:' +
  [
    // 境外主流新闻 / 国际频道
    '^(BBC|CNN|Fox LiveNow|ABC News Live|NBC News Now|CBC News|Sky News|SKY|Al Jazeera|Arirang|NHK World|TRT World|WionNews|Newsmax|GB News|CBN News|DW|CNA|KBS world|VoA TV China|Taiwan Plus( TV)?|TBS|FIFA\\+|Dubai One|Fashion TV|Trace Sports|RT(?:\\s|_|-|$)|Bloomberg (Asia|TV Asia|Originals)|Disney International|AXS TV Now|Love Nature|Wild Earth|Wild Planet|Clarity 4K|Stadium|Tastemade|MovieSphere|The Lego Channel|NextUp Live Comedy|Fight Network|ION( Plus)?|&Flix HD|Supreme Master TV|HomePlus|TV BRICS Chinese|Dragon TV International|Zhejiang International Channel|ABN China|Angel TV Chinese|Ando TV|Bread TV|Global News)',
    // 境外 FAST 平台常见英文频道名（不含国内台英文名，如 China Weather Channel / Chuzhou News Channel）
    '^(Pop|KPop|Good( 2)?|CHU|KIX|JP1|NU2?|mnews|Pet Club TV|Beautiful Life TV)',
  ].join('|') +
  ')(?=$|[\\s（])',
  'i'
)

// RT 多语种国际频道（RT News / RT Doc-Русский / RT DE / RT Español …）
const OVERSEAS_RT_RE = /^RT(?=$|[\s（_-])/i

// 3) 境外流媒体源站 / 地区限定 FAST 平台域名（SamsungTVPlus 的 i.mjh.nz、jmp2.uk 等）
// 按 path 精确匹配，避免误伤经海外 CDN 转发的国内省级台（如 restream.pdtvhd.com 上的安徽/河北卫视）
const OVERSEAS_HOST_RE =
  /(^|\.)(i\.mjh\.nz|jmp2\.uk|amagi\.tv|streamsy\.online|suprememastertv\.com|rttv\.com)$/i

const OVERSEAS_URL_RE =
  /\/SamsungTVPlus\/|\/sam-(US|GB|CA|AU)|bcovlive-a\.akamaihd\.net|voa-ingest\.akamaized\.net|mediaserver\.abnvideos\.com|janya-digimix\.akamaized\.net|video\.bread-tv\.com|chibrics\.mediacdn\.ru/i

function isGeoBlockedOrOverseas(ch) {
  const name = stripDecor(ch.name || '')
  const group = stripDecor(ch.group || '')
  if (GEO_BLOCKED_RE.test(name) || GEO_BLOCKED_RE.test(group)) return true
  if (OVERSEAS_NAME_RE.test(name) || OVERSEAS_RT_RE.test(name)) return true
  const url = String(ch.url || '')
  if (OVERSEAS_HOST_RE.test(url) || OVERSEAS_URL_RE.test(url)) return true
  return false
}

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
// group 上下文：同名频道在不同地区/分组各有一路时不能合并（P0-2）。
// 上下文用 stripDecor 归一（去掉 emoji/空格），避免上游把「☘️浙江频道」和「浙江频道」误拆；
// 不在这里做 canonGroup 归类，否则「北京新闻」在「北京/上海」两组都会被归成北京而误合并。
function dedupKey(name, group) {
  // 先摘掉 (720p) / [Geo-blocked] / [Not 24/7] 这类附加标签——同一个台的不同画质源
  const cleaned = stripDecor(name).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
  const raw = cleaned.toLowerCase()
  // `+` 是频道身份的一部分：CCTV-5+ 与 CCTV-5 是两台，不能一起剥掉
  const base = raw.replace(/[^\u4e00-\u9fa5a-z0-9+]/g, '')
  const stripped = base.replace(QUALITY_TAIL_RE, '')
  let key
  if (!stripped || stripped === base) key = normalizeCctv(base)
  else if (/[\u4e00-\u9fa5]$/.test(stripped) || /^cctv\d+\+?$/.test(stripped)) key = normalizeCctv(stripped)
  else key = normalizeCctv(base)
  if (group) key += '|' + stripDecor(group).toLowerCase()
  return key
}

// CCTV-1 综合 与 CCTV-1 是同一个台，主干说明「综合」并入主干
function normalizeCctv(base) {
  // 保留 `+`：cctv5+ 是独立频道；只把综合/高清等后缀并回主干
  return base.replace(/^(cctv\d+\+?)(综合|高清|超高清|标清)$/, '$1')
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
  // 兼容双引号 / 单引号 / 无引号三种写法（上游三种都有）
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g
  let m
  while ((m = re.exec(line))) {
    attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || ''
  }

  let inQuote = false
  let quoteChar = ''
  let lastComma = -1
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"' || c === "'") {
      if (!inQuote) { inQuote = true; quoteChar = c }
      else if (c === quoteChar) { inQuote = false; quoteChar = '' }
    }
    else if (c === ',' && !inQuote) lastComma = i
  }
  const title = lastComma >= 0 ? line.slice(lastComma + 1).trim() : ''
  return { attrs, title }
}

// 解析 m3u / m3u8 文本 → [{name, url, group, logo, tvgId}]
// 允许 EXTINF 与 URL 之间夹着 #EXTVLCOPT / #EXTHTTP 之类的行
// 数组上另挂 .epg（#EXTM3U 的 x-tvg-url / tvg-url），供 EPG 链路透传
function parseM3U(text, sourceName) {
  const out = []
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  let pending = null
  let pendingGroup = ''
  let epg = ''

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    if (line.startsWith('#EXTM3U')) {
      const { attrs } = parseExtinf(line)
      epg = String(attrs['x-tvg-url'] || attrs['tvg-url'] || '').trim()
      continue
    }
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
    if (line.startsWith('#EXTVLCOPT') || line.startsWith('#EXTHTTP')) {
      if (pending) {
        const eq = line.indexOf('=')
        if (eq >= 0) {
          const key = line.slice(0, eq).trim().toLowerCase().replace(/^#extvlcopt/, '#extvlcopt')
          const val = line.slice(eq + 1).trim()
          if (key === '#extvlcopt:http-referrer') {
            pending.headers = pending.headers || {}
            pending.headers.Referer = val
          } else if (key === '#extvlcopt:http-user-agent') {
            pending.headers = pending.headers || {}
            pending.headers['User-Agent'] = val
          }
        }
      }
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
        ...(pending.headers ? { headers: pending.headers } : {}),
      })
    }
    pending = null
    pendingGroup = ''
  }
  out.epg = epg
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
    // net.isIP 同时覆盖 IPv4 与 IPv6；URL.hostname 里的 IPv6 带方括号，先剥掉
    const h = new URL(ch.url).hostname.replace(/^\[|\]$/g, '')
    if (!net.isIP(h)) s += 6 // 域名比裸 IP（v4/v6）更稳定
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
  let geo = 0
  let dup = 0
  let epg = ''

  for (const pack of packs || []) {
    const list = parseM3U(pack.text, pack.name)
    if (!epg && list.epg) epg = list.epg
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
      if (isGeoBlockedOrOverseas(ch)) {
        geo++
        continue
      }
      channels.push(ch)
    }
  }

  const byName = new Map()
  const score = (ch) => qualityScore(ch.name) * 100 + urlScore(ch, srcWeights[ch.source])
  for (const ch of channels) {
    const key = dedupKey(ch.name, ch.group)
    if (!key) {
      bad++
      continue
    }
    let entry = byName.get(key)
    if (!entry) {
      entry = { items: [] }
      byName.set(key, entry)
    } else dup++
    entry.items.push({ ch, score: score(ch) })
  }

  // 保留候选地址：入选 URL 探活失败时，聚合脚本按分数依次回退；同时不重复同一 URL
  const unique = []
  for (const entry of byName.values()) {
    entry.items.sort((a, b) => b.score - a.score || a.ch.name.length - b.ch.name.length)
    const best = entry.items[0].ch
    const seen = new Set()
    const candidates = []
    for (const it of entry.items) {
      if (seen.has(it.ch.url)) continue
      seen.add(it.ch.url)
      candidates.push(it.ch.url)
    }
    unique.push({ ...best, group: canonGroup(best), candidates })
  }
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

  unique.epg = epg
  return {
    channels: unique,
    groups,
    meta: { epg },
    stats: { input, bad, adult, geo, dup, channels: unique.length, groups: groups.length, upstreams: report },
  }
}

function esc(s) {
  return String(s == null ? '' : s).replace(/"/g, "'").replace(/\r?\n/g, ' ').trim()
}

function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/[\r\n]/g, ' ')
    .trim()
}

// 输出 m3u（TVBox / MoonTVPlus / 大部分播放器都认）
function toM3U(channels, meta = {}) {
  const epg = meta.epg || (channels && channels.epg) || ''
  const lines = [epg ? `#EXTM3U x-tvg-url="${escAttr(epg)}"` : '#EXTM3U']
  for (const ch of channels) {
    const attrs = [`tvg-name="${esc(ch.name)}"`]
    if (ch.tvgId) attrs.push(`tvg-id="${esc(ch.tvgId)}"`)
    if (ch.logo) attrs.push(`tvg-logo="${esc(ch.logo)}"`)
    attrs.push(`group-title="${esc(ch.group)}"`)
    lines.push(`#EXTINF:-1 ${attrs.join(' ')},${esc(ch.name)}`)
    // P2-9：把解析到的 UA / Referer 原样透传，避免播放器起播时被源站拒掉
    if (ch.headers && typeof ch.headers === 'object') {
      if (ch.headers.Referer) {
        lines.push(`#EXTVLCOPT:http-referrer=${String(ch.headers.Referer).replace(/[\r\n]/g, ' ').trim()}`)
      }
      if (ch.headers['User-Agent']) {
        lines.push(`#EXTVLCOPT:http-user-agent=${String(ch.headers['User-Agent']).replace(/[\r\n]/g, ' ').trim()}`)
      }
    }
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
  isGeoBlockedOrOverseas,
  canonGroup,
  urlScore,
  buildLive,
  toM3U,
  toTXT,
  PROVINCES,
  GROUP_ORDER,
}

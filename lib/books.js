// lib/books.js —— 阅读（Legado）书源：合并、去重、成人分档
// 书源是「数组」，字段和短剧清单完全不同，所以单独一套纯函数，不与 variants.js 混用。

// 分组里出现这些即判为成人（上游用「成人书源」这一组名）
const ADULT_GROUP_RE = /成人|🔞|🔞|18\+|H书源|色情/i
// 名字里的成人标记（有些源没进成人分组，但名字写明了）
const ADULT_NAME_RE = /🔞|成人|色情|黄书|淫|无码|女优|AV-|里番|工口|R18/i

function cleanUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '').toLowerCase()
}

// 只认能真正解析的书源：有 http(s) 地址，且搜索/发现/详情规则至少有一项
function isUsable(src) {
  if (!src || typeof src !== 'object') return false
  if (!src.bookSourceName || !src.bookSourceUrl) return false
  if (!/^https?:\/\//i.test(src.bookSourceUrl)) return false
  return Boolean(src.ruleSearch || src.ruleExplore || src.ruleBookInfo)
}

function isAdult(src) {
  return ADULT_GROUP_RE.test(String(src.bookSourceGroup || '')) || ADULT_NAME_RE.test(String(src.bookSourceName || ''))
}

// 同站重复时保留信息量更大的那条（规则越全越好用）
function richness(s) {
  let n = 0
  for (const k of ['ruleSearch', 'ruleExplore', 'ruleBookInfo', 'ruleContent', 'ruleToc', 'searchUrl', 'exploreUrl']) {
    if (s[k]) n += JSON.stringify(s[k]).length
  }
  return n
}

function mergeBooks(lists) {
  const byUrl = new Map()
  let input = 0, dup = 0, bad = 0
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const src of list) {
      input++
      if (!isUsable(src)) { bad++; continue }
      const key = cleanUrl(src.bookSourceUrl)
      const prev = byUrl.get(key)
      if (prev) {
        dup++
        if (richness(src) > richness(prev)) byUrl.set(key, src)
      } else {
        byUrl.set(key, src)
      }
    }
  }
  const all = [...byUrl.values()]
  const sfw = all.filter(s => !isAdult(s))
  const adult = all.filter(isAdult)
  return {
    all,
    sfw,
    adult,
    stats: { input, dup, bad, unique: all.length, sfw: sfw.length, adult: adult.length },
  }
}

// 顺序稳定：先分组、再名字。这样每周 diff 干净，客户端里也不会乱跳
function stableSort(list) {
  return [...list].sort((a, b) => {
    const g = String(a.bookSourceGroup || '').localeCompare(String(b.bookSourceGroup || ''), 'zh-CN')
    if (g) return g
    return String(a.bookSourceName || '').localeCompare(String(b.bookSourceName || ''), 'zh-CN')
  })
}

function buildBookPacks(lists) {
  const merged = mergeBooks(lists)
  return {
    full: stableSort(merged.all),
    sfw: stableSort(merged.sfw),
    stats: merged.stats,
  }
}

module.exports = { cleanUrl, isUsable, isAdult, mergeBooks, stableSort, buildBookPacks, ADULT_GROUP_RE, ADULT_NAME_RE }

// lib/variants.js —— 由全量配置派生 jingjian / jin18 / meta / 白名单（纯函数，方便单测）
const { cleanApi, norm, hostOf, isAdultName } = require('./core')

function buildVariants(full, adultList) {
  if (!full || !full.api_site) throw new Error('full 配置缺失 api_site')
  const adultSet = new Set((adultList || []).map((x) => norm(x)))
  const fullEntries = Object.entries(full.api_site).filter(([, v]) => v && v.api)

  const jingjianEntries = fullEntries.filter(([, v]) => !v._comment)
  const isAdultEntry = ([key, v]) =>
    adultSet.has(norm(key)) || adultSet.has(norm(v.api)) || isAdultName(v.name, key)
  const jin18Entries = jingjianEntries.filter((e) => !isAdultEntry(e))

  const pack = (entries) => {
    const api_site = {}
    for (const [k, v] of entries) api_site[k] = { name: v.name, api: cleanApi(v.api), detail: v.detail || '' }
    return { cache_time: full.cache_time || 7200, api_site }
  }

  const hosts = new Set()
  for (const [, v] of fullEntries) {
    const h1 = hostOf(v.api)
    if (h1) hosts.add(h1)
    const h2 = hostOf(v.detail)
    if (h2) hosts.add(h2)
  }

  const adultKeys = new Set()
  for (const [k, v] of fullEntries) if (isAdultEntry([k, v])) adultKeys.add(norm(k))

  return {
    jingjian: pack(jingjianEntries),
    jin18: pack(jin18Entries),
    hosts: [...hosts].sort(),
    adultKeys: [...adultKeys].sort(),
    counts: {
      full: fullEntries.length,
      jingjian: jingjianEntries.length,
      jin18: jin18Entries.length,
      adult: adultKeys.size,
    },
  }
}

module.exports = { buildVariants }

#!/usr/bin/env node
// build_variants.js —— 由 LunaTV-config.json 派生对外发布的数据
//
// 语义（写进 README 与首页，避免再搞混）：
//   LunaTV-config.json / full   全量，含 18+
//   jingjian.json               全量，含 18+（只去掉 _comment 标记项）
//   jin18.json                  **剔除 18+**，给普通用户用（/sfw 指向这里）
//
// 同时产出：
//   meta.json             源数/生成时间，供 /health 与客户端判断新鲜度
//   proxy-allowlist.json  代理白名单主机，worker 用它把 ?url= 从开放代理收成白名单
const fs = require('fs')
const path = require('path')
const { buildVariants } = require('./lib/variants')

const ROOT = __dirname
const readJSON = (p, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (e) {
    return fallback
  }
}
const { atomicWriteFileSync } = require('./lib/core')
const writeJSON = (p, obj) => atomicWriteFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')

const full = readJSON(path.join(ROOT, 'LunaTV-config.json'), null)
const adultList = readJSON(path.join(ROOT, 'adult.json'), { adult: [] }).adult || []

let v
try {
  v = buildVariants(full, adultList)
} catch (e) {
  console.error('❌ ' + e.message)
  process.exit(1)
}

if (v.counts.jingjian === 0) {
  console.error('❌ jingjian 为空，拒绝生成')
  process.exit(1)
}
if (v.counts.jin18 < Math.floor(v.counts.jingjian * 0.4)) {
  console.error(`❌ jin18 (${v.counts.jin18}) 不足 jingjian (${v.counts.jingjian}) 的 40%，疑似成人清单误伤，拒绝生成`)
  process.exit(1)
}
if (v.counts.jin18 === 0) {
  console.error('❌ jin18 为空，拒绝生成')
  process.exit(1)
}

const generatedAt = new Date().toISOString()
const meta = {
  generatedAt,
  generatedAtCST: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST',
  cache_time: full.cache_time || 7200,
  counts: v.counts,
  ...(typeof full.upstream_ok === 'number' ? { upstream_ok: full.upstream_ok } : {}),
  semantics: {
    sfw: '无 18+（= jin18）',
    jin18: '无 18+',
    jingjian: '全量含 18+',
    full: '全量含 18+',
  },
}

writeJSON(path.join(ROOT, 'jingjian.json'), v.jingjian)
writeJSON(path.join(ROOT, 'jin18.json'), v.jin18)
writeJSON(path.join(ROOT, 'meta.json'), meta)
writeJSON(path.join(ROOT, 'proxy-allowlist.json'), { updated: generatedAt, hosts: v.hosts })

console.log(`✅ full ${v.counts.full} / jingjian ${v.counts.jingjian} / jin18 ${v.counts.jin18}（成人 ${v.counts.adult}）`)
console.log(`✅ 代理白名单 ${v.hosts.length} 个主机`)

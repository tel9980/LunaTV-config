#!/usr/bin/env node
/**
 * 路线 B 构建器：把公开音源脚本打包成一个洛雪「自定义源」，放到 Worker 路由 /lx/lx.js。
 *
 *   node build_lx.js            # 正常构建：按上游 health-state.json 剔除明确失效的源
 *   node build_lx.js --all      # 跳过健康过滤，全部打包（调试用）
 *   node build_lx.js --only a,b # 只打包指定源
 *   node build_lx.js --exclude a,b
 *   node build_lx.js --verify   # 打包后跑 verify_lx.js 健康门禁（可用源不足则退出 1）
 *
 * 合规：只做技术聚合与在线导入转发，不托管、不解码、不缓存任何音频内容；
 *       洛雪原始协议（24 小时内清除版权数据 / 禁止商业使用）由最终使用者承担。
 *
 * 产物：dist/lx.js
 */
'use strict'

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const https = require('https')

const ROOT = __dirname
const POOL_FILE = path.join(ROOT, 'lx-sources-pool.json')
const ENGINE_FILE = path.join(ROOT, 'engine.template.js')
const DIST = path.join(ROOT, 'dist', 'lx.js')
const TESTED_FILE = path.join(ROOT, 'lx-tested-good.json')
const HEALTH_URL =
  'https://raw.githubusercontent.com/pdone/lx-music-source/health-status/health-state.json'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const value = (name) => {
  const i = argv.indexOf('--' + name)
  return i < 0 ? null : (argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean)
}

// Node 自带 https 即可；保留一条 git 兜底给受限网络（与上游 build.js 一致）
function fetchText(url, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'lx-route-b/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        return fetchText(res.headers.location, timeout).then(resolve, reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error('HTTP ' + res.statusCode + ' ' + url))
      }
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve(data))
    })
    req.setTimeout(timeout, () => req.destroy(new Error('timeout ' + url)))
    req.on('error', reject)
  })
}

function fetchHealth() {
  if (flag('all')) return Promise.resolve({ sources: {}, updatedAt: null, ok: false, skipped: false })
  return fetchText(HEALTH_URL)
    .then((raw) => {
      const json = JSON.parse(raw)
      return {
        sources: json.sources || {},
        updatedAt: json.updated_at || '未知',
        ok: true,
        skipped: false
      }
    })
    .catch((e) => {
      console.warn('健康状态拉取失败，本次不做过滤: ' + String(e.message).split('\n')[0])
      return { sources: {}, updatedAt: null, ok: false, skipped: true }
    })
}

// 洛雪 CSP = default-src 'none'：不能 eval/new Function。
// 子源以静态函数内联，构建期把源码里对 globalThis.lx 的引用改写成形参 __lx_agg。
const LX_PARAM = '__lx_agg'
const LX_REF = /globalThis\s*\.\s*lx(?![\w$])|globalThis\s*\[\s*(['"])(?:lx|\\x6[cC]\\x78|\\u006[cC]\\u007[8])\1\s*\]/g

function inlineChild(name, code) {
  const rewritten = code.replace(/\r\n/g, '\n').replace(LX_REF, LX_PARAM)
  // 二次检查：漏网引用会去摸真正的 window.lx，覆盖洛雪的 request handler
  if (LX_REF.test(rewritten)) throw new Error(name + ' 还有没改写掉的 lx 引用')
  LX_REF.lastIndex = 0
  return `  {\n    n: ${JSON.stringify(name)},\n    c: function (${LX_PARAM}) {\n${rewritten}\n    }\n  }`
}

const header = (children, build) => `/*!
 * @name 洛雪聚合音源（路线 B · 在线导入版）
 * @description ${children.length} 个音源并发级联，由 Worker 路由 /lx/lx.js 提供
 * @version 1.0.1
 * @author lx-route-b
 */
/* 构建锚点: upstream=pdone/lx-music-source@${build.upstream} health=${build.health} tested=${build.tested} sources=${children.length} */
`

async function main() {
  const pool = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'))
  const only = value('only')
  const exclude = new Set(value('exclude') || [])
  const health = await fetchHealth()
  const excludedSt = new Set(pool.health.statuses_excluded || [])
  const platforms = pool.platforms || []

  const children = []
  const skipped = []
  const untested = []

  // 实测门禁（默认开启）：只收录 test_sources.js 真调 musicUrl 通过的源。
  // --all 跳过一切过滤（调试用）；--no-tested 只保留上游 health 过滤。
  let testedGood = null
  if (!flag('all') && !flag('no-tested')) {
    if (!fs.existsSync(TESTED_FILE)) {
      throw new Error('缺少 ' + path.relative(ROOT, TESTED_FILE) + '，请先跑 node test_sources.js')
    }
    const tested = JSON.parse(fs.readFileSync(TESTED_FILE, 'utf8'))
    if (tested.partial) throw new Error('测试报告是部分源(--only)生成的，不能用于构建，请跑全量 test_sources.js')
    const ageMs = Date.now() - new Date(tested.updated_at).getTime()
    if (!isFinite(ageMs) || ageMs > 24 * 3600 * 1000) {
      throw new Error('实测报告超过 24 小时，请重新跑 node test_sources.js')
    }
    testedGood = new Set(tested.good || [])
  }

  for (const src of pool.sources) {
    const name = src.name
    if (only && !only.includes(name)) continue
    if (exclude.has(name)) continue
    if (testedGood && !testedGood.has(name)) {
      skipped.push({ name, reason: '未通过 musicUrl 实测' })
      continue
    }
    if (health.ok && !only) {
      const st = health.sources[name]
      if (excludedSt.has(st)) {
        skipped.push({ name, reason: st })
        continue
      }
      if (!st) untested.push(name)
    }
    let code
    try {
      code = await fetchText(src.url)
    } catch (e) {
      console.warn(`拉取 ${name} 失败，跳过: ${e.message}`)
      skipped.push({ name, reason: '拉取失败: ' + e.message })
      continue
    }
    children.push({ name, code })
  }

  if (!children.length) throw new Error('没有可用音源，构建中止')

  // 必须用函数形式的 replacement：混淆子源码里含 $' $& 等序列，
  // 字符串形式的 replacement 会把它们当特殊替换模式，破坏产物语法。
  const body = fs
    .readFileSync(ENGINE_FILE, 'utf8')
    .replace('__CHILDREN__', () => '[\n' + children.map((c) => inlineChild(c.name, c.code)).join(',\n') + '\n]')
    .replace('__PLATFORMS__', () => JSON.stringify(platforms))

  const build = {
    upstream: pool.upstream.branch || 'main',
    health: flag('all') ? '已跳过(--all)' : health.ok ? health.updatedAt : '未拉取(不做过滤)',
    tested: testedGood ? '实测通过(' + testedGood.size + ')' : '已跳过(--no-tested)'
  }
  fs.mkdirSync(path.dirname(DIST), { recursive: true })
  fs.writeFileSync(DIST, header(children, build) + body, 'utf8')

  const kb = (fs.statSync(DIST).size / 1024).toFixed(0)
  console.log(`打包完成: ${path.relative(ROOT, DIST)}  ${kb} KB  (${children.length} 个音源)`)
  console.log(`  上游: ${pool.upstream.repo}`)
  console.log(`  健康状态: ${build.health}`)
  for (const c of children) console.log(`  + ${c.name}  ${(c.code.length / 1024).toFixed(0)} KB`)
  if (skipped.length) {
    console.log(`过滤/跳过 ${skipped.length} 个:`)
    for (const s of skipped) console.log(`  - ${s.name}  ${s.reason}`)
  }
  if (untested.length) console.log('未检测但已纳入: ' + untested.join(', '))

  if (flag('verify')) {
    try {
      const minPlatforms = value('min-platforms') || '1'
      const out = execFileSync(process.execPath, [path.join(ROOT, 'verify_lx.js'), DIST, '--min-platforms', minPlatforms], {
        encoding: 'utf8',
        stdio: 'inherit'
      })
    } catch (e) {
      console.error('健康门禁失败，产物已写出但不建议发布: ' + e.message)
      process.exitCode = 1
    }
  }
}

main().catch((e) => {
  console.error(e.stack || e)
  process.exit(1)
})

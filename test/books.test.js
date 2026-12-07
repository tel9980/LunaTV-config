import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const B = require('../lib/books.js')

const src = (name, url, extra = {}) => ({ bookSourceName: name, bookSourceUrl: url, ...extra })

test('isUsable 拒掉没有规则或地址非 http 的条目', () => {
  assert.equal(B.isUsable(src('a', 'https://a.com', { ruleSearch: {} })), true)
  assert.equal(B.isUsable(src('a', 'ftp://a.com', { ruleSearch: {} })), false)
  assert.equal(B.isUsable({ bookSourceName: 'a', bookSourceUrl: 'https://a.com' }), false)
  assert.equal(B.isUsable(null), false)
})

test('isAdult 认分组也认名字', () => {
  assert.equal(B.isAdult({ bookSourceGroup: '成人书源', bookSourceName: 'x' }), true)
  assert.equal(B.isAdult({ bookSourceGroup: '综合其他', bookSourceName: '🔞某站' }), true)
  assert.equal(B.isAdult({ bookSourceGroup: '综合其他', bookSourceName: '某站' }), false)
})

test('mergeBooks 同站去重，保留规则更全的那条', () => {
  const thin = src('A', 'https://a.com/', { ruleSearch: { a: 1 } })
  const fat = src('A2', 'https://A.com', { ruleSearch: { a: 1 }, ruleBookInfo: { b: 2 }, ruleContent: { c: 3 } })
  const out = B.mergeBooks([[thin], [fat]])
  assert.equal(out.all.length, 1)
  assert.equal(out.all[0].bookSourceName, 'A2', '应保留信息量大的那条')
  assert.equal(out.stats.dup, 1)
})

test('mergeBooks 分干净版与全量，计数自洽', () => {
  const out = B.mergeBooks([[
    src('普通站', 'https://a.com', { ruleSearch: {} }),
    src('成人站', 'https://b.com', { ruleSearch: {}, bookSourceGroup: '成人书源' }),
    { bookSourceName: '坏条', bookSourceUrl: 'https://c.com' },
  ]])
  assert.equal(out.all.length, 2)
  assert.equal(out.sfw.length, 1)
  assert.equal(out.adult.length, 1)
  assert.equal(out.stats.bad, 1)
  assert.equal(out.all.length, out.sfw.length + out.adult.length)
})

test('stableSort 先按分组再按名字', () => {
  const a = { bookSourceGroup: 'B组', bookSourceName: '甲' }
  const b = { bookSourceGroup: 'A组', bookSourceName: '乙' }
  const c = { bookSourceGroup: 'B组', bookSourceName: '丙' }
  const out = B.stableSort([a, b, c]).map(x => x.bookSourceName)
  assert.deepEqual(out, ['乙', '丙', '甲'])
})

test('buildBookPacks 输出全量≥干净版', () => {
  const p = B.buildBookPacks([[src('甲', 'https://a.com', { ruleSearch: {} })]])
  assert.ok(Array.isArray(p.full) && Array.isArray(p.sfw))
  assert.ok(p.full.length >= p.sfw.length)
})

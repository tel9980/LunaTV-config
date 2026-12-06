// test/core.test.js —— node:test，零依赖：node --test test/
const test = require('node:test')
const assert = require('node:assert')
const { cleanApi, norm, hostOf, isAdultName, dedupeNameKey } = require('../lib/core')
const { buildVariants } = require('../lib/variants')

test('cleanApi 去掉 ?url= 包装与尾斜杠', () => {
  assert.equal(cleanApi('https://a.com/api.php/provide/vod/'), 'https://a.com/api.php/provide/vod')
  assert.equal(cleanApi('https://x.dev/?url=https://a.com/api'), 'https://x.dev')
  assert.equal(cleanApi('  https://a.com/vod  '), 'https://a.com/vod')
})

test('norm 小写化，用于去重', () => {
  assert.equal(norm('HTTPS://A.COM/Vod/'), 'https://a.com/vod')
  assert.equal(norm('https://a.com/vod'), norm('https://A.com/vod/'))
})

test('hostOf 取主机名', () => {
  assert.equal(hostOf('https://api.ukuapi.com/api.php/provide/vod'), 'api.ukuapi.com')
  assert.equal(hostOf('不是URL'), '')
})

test('isAdultName 只做初筛，命中常见命名', () => {
  assert.ok(isAdultName('🔞色猫资源'))
  assert.ok(isAdultName('AV-森林资源'))
  assert.ok(isAdultName('福利社'))          // 不带前缀也要能抓
  assert.ok(!isAdultName('🎬天涯影视'))
  assert.ok(!isAdultName('TV-最大点播'))
})

test('dedupeNameKey 忽略前缀/emoji，用于同名换域名去重', () => {
  assert.equal(dedupeNameKey('🔞森林资源'), dedupeNameKey('AV-森林资源'))
  assert.equal(dedupeNameKey('🎬天涯影视'), '天涯影视')
  assert.notEqual(dedupeNameKey('樱花资源'), dedupeNameKey('樱花资源2'))
})

const fixture = {
  cache_time: 7200,
  api_site: {
    'https://a.com/vod': { name: '🎬A资源', api: 'https://a.com/vod', detail: 'https://a.com' },
    'https://b.com/vod': { name: '🔞B资源', api: 'https://b.com/vod', detail: '' },
    'https://c.com/vod': { name: 'C资源', api: 'https://c.com/vod', _comment: '停用' },
    'https://d.com/vod': { name: '福利社', api: 'https://d.com/vod' },
  },
}

test('buildVariants：jingjian 只去 _comment，jin18 用清单+正则剔成人', () => {
  const v = buildVariants(fixture, ['https://d.com/vod'])
  assert.equal(v.counts.full, 4)
  assert.equal(v.counts.jingjian, 3)                 // C 带 _comment 被去掉
  assert.ok(!('https://c.com/vod' in v.jingjian.api_site))
  assert.equal(v.counts.jin18, 1)                    // 只剩 A
  assert.ok('https://a.com/vod' in v.jin18.api_site)
  assert.ok(!('https://b.com/vod' in v.jin18.api_site))
  assert.ok(!('https://d.com/vod' in v.jin18.api_site)) // 清单里有的也剔
})

test('buildVariants：没有 adult.json 时靠名字正则兜底', () => {
  const v = buildVariants(fixture, [])
  assert.ok(!('https://b.com/vod' in v.jin18.api_site)) // 🔞 前缀
  assert.ok(!('https://d.com/vod' in v.jin18.api_site)) // 福利
  assert.equal(v.counts.jin18, 1)
})

test('buildVariants：白名单包含 api 与 detail 的主机', () => {
  const v = buildVariants(fixture, [])
  assert.ok(v.hosts.includes('a.com'))
  assert.ok(v.hosts.includes('b.com'))
})

test('buildVariants：空配置要抛错', () => {
  assert.throws(() => buildVariants({}, []))
  assert.throws(() => buildVariants(null, []))
})

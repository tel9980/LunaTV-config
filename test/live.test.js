const test = require('node:test')
const assert = require('node:assert')
const {
  parseM3U,
  parseExtinf,
  normName,
  dedupKey,
  qualityScore,
  canonGroup,
  isBogusName,
  isAdultLive,
  isGeoBlockedOrOverseas,
  buildLive,
  toM3U,
  toTXT,
  urlScore,
} = require('../lib/live')
const { evaluateGate, probeChannels } = require('../aggregate_live')

const SAMPLE = `#EXTM3U x-tvg-url="http://e.xml"
#EXTINF:-1 tvg-id="cctv1" tvg-name="CCTV1" tvg-logo="http://l/cctv1.png" group-title="📺央视频道",CCTV-1 综合
http://a.example/cctv1.m3u8
#EXTINF:-1 group-title="☘️浙江频道",浙江卫视高清
http://b.example/zj.m3u8
#EXTINF:-1 group-title="🕘️更新时间",2026-08-27 14:06:22
http://c.example/update.m3u8
#EXTINF:-1 group-title="河南",河南卫视
http://d.example/hn.m3u8
`

test('parseExtinf 取属性与逗号后的标题（属性里的逗号不算分隔）', () => {
  const { attrs, title } = parseExtinf(
    '#EXTINF:-1 tvg-name="A,B" tvg-logo="http://x/y.png" group-title="G1",真标题'
  )
  assert.strictEqual(attrs['tvg-name'], 'A,B')
  assert.strictEqual(attrs['tvg-logo'], 'http://x/y.png')
  assert.strictEqual(attrs['group-title'], 'G1')
  assert.strictEqual(title, '真标题')
})

test('parseExtinf 兼容单引号与无引号属性', () => {
  const single = parseExtinf("#EXTINF:-1 tvg-name='A,B' group-title='G1',真标题")
  assert.strictEqual(single.attrs['tvg-name'], 'A,B')
  assert.strictEqual(single.attrs['group-title'], 'G1')
  assert.strictEqual(single.title, '真标题')
  const bare = parseExtinf('#EXTINF:-1 tvg-id=cctv5+ group-title=G2,频道乙')
  assert.strictEqual(bare.attrs['tvg-id'], 'cctv5+')
  assert.strictEqual(bare.attrs['group-title'], 'G2')
  assert.strictEqual(bare.title, '频道乙')
})

test('parseM3U 提取 x-tvg-url / EXTVLCOPT 的 UA 与 Referer', () => {
  const list = parseM3U(`#EXTM3U x-tvg-url="http://epg.example/xml"
#EXTINF:-1 group-title="G",频道甲
#EXTVLCOPT:http-referrer=http://ref.example/
#EXTVLCOPT:http-user-agent=MyPlayer/1.0
http://a.example/1.m3u8
`, 'src')
  assert.strictEqual(list.epg, 'http://epg.example/xml')
  assert.strictEqual(list[0].headers.Referer, 'http://ref.example/')
  assert.strictEqual(list[0].headers['User-Agent'], 'MyPlayer/1.0')
})

test('toM3U 保留 EPG 首行与 EXTVLCOPT 透传行', () => {
  const channels = [{
    name: '频道甲', group: '其他', url: 'http://a.example/1.m3u8',
    headers: { Referer: 'http://ref.example/', 'User-Agent': 'MyPlayer/1.0' },
  }]
  const m3u = toM3U(channels, { epg: 'http://epg.example/xml' })
  assert.ok(m3u.startsWith('#EXTM3U x-tvg-url="http://epg.example/xml"'))
  assert.ok(m3u.includes('#EXTVLCOPT:http-referrer=http://ref.example/'))
  assert.ok(m3u.includes('#EXTVLCOPT:http-user-agent=MyPlayer/1.0'))
  const back = parseM3U(m3u, 'x')
  assert.strictEqual(back.epg, 'http://epg.example/xml')
  assert.strictEqual(back[0].headers['User-Agent'], 'MyPlayer/1.0')
})

test('parseM3U 跳过伪频道行、支持 EXTVLCOPT 夹在中间', () => {
  const text = `#EXTM3U
#EXTINF:-1 group-title="G",频道甲
#EXTVLCOPT:http-user-agent=x
http://a.example/1.m3u8
#EXTINF:-1,频道乙
http://a.example/2.m3u8
#EXTINF:-1,没有地址的条目
`
  const list = parseM3U(text, 'src')
  assert.strictEqual(list.length, 2)
  assert.deepStrictEqual(list.map((x) => x.name), ['频道甲', '频道乙'])
  assert.strictEqual(list[0].source, 'src')
})

test('isBogusName 拦住更新时间、纯数字、测试名', () => {
  assert.ok(isBogusName('2026-08-27 14:06:22'))
  assert.ok(isBogusName('更新时间'))
  assert.ok(isBogusName('123456'))
  assert.ok(isBogusName(''))
  assert.ok(isBogusName('http://x.y/z'))
  assert.ok(!isBogusName('CCTV-1 综合'))
  assert.ok(!isBogusName('浙江卫视'))
})

test('isAdultLive 命中成人词但放过普通频道', () => {
  assert.ok(isAdultLive({ name: '🔞某台', group: '' }))
  assert.ok(isAdultLive({ name: 'x', group: '成人频道' }))
  assert.ok(!isAdultLive({ name: '广西综艺旅游', group: '广西' }))
})

test('canonGroup 把各上游花式分组收敛到固定档位', () => {
  assert.strictEqual(canonGroup({ name: 'CCTV-1 综合', group: '📺央视频道' }), '央视')
  assert.strictEqual(canonGroup({ name: '湖南卫视高清', group: '湖南台' }), '卫视')
  assert.strictEqual(canonGroup({ name: '翡翠台', group: '港澳台频道' }), '港澳台')
  // 卫视优先于省份：河南卫视属于卫星频道，进「卫视」而不是「河南」
  assert.strictEqual(canonGroup({ name: '河南卫视', group: '河南' }), '卫视')
  assert.strictEqual(canonGroup({ name: '河南民生频道', group: '河南' }), '河南')
  // 「咪咕央视」这类整包平台分组不能当央视判据，名字里没写央视就进其他
  assert.strictEqual(canonGroup({ name: '某频道', group: '咪咕央视' }), '其他')
  assert.strictEqual(canonGroup({ name: '兵器科技', group: '📺央视频道' }), '其他')
  assert.strictEqual(canonGroup({ name: '大湾区卫视', group: '📺央视频道' }), '卫视')
  assert.strictEqual(canonGroup({ name: '1905电影网', group: '' }), '电影')
  assert.strictEqual(canonGroup({ name: '第一剧场', group: '央视频道' }), '剧集')
  assert.strictEqual(canonGroup({ name: '随便台', group: 'Culture' }), '其他')
})

test('dedupKey 剥画质尾巴但保留 CCTV4K 这类身份', () => {
  assert.strictEqual(dedupKey('湖南卫视'), dedupKey('湖南卫视4K'))
  assert.strictEqual(dedupKey('湖南卫视'), dedupKey('湖南卫视高清'))
  assert.strictEqual(dedupKey('咪咕视频4K-2'), '咪咕视频')
  assert.strictEqual(dedupKey('CCTV-4K 超高清'), 'cctv4k超高清')
  assert.notStrictEqual(dedupKey('CCTV1'), dedupKey('CCTV4K'))
  // CCTV-1 综合 与 CCTV-1 是同一个台
  assert.strictEqual(dedupKey('CCTV-1 综合'), dedupKey('CCTV-1'))
  // [Geo-blocked] / (720p) 这类附加标签不参与去重
  assert.strictEqual(dedupKey('CCTV-6 [Geo-blocked]'), dedupKey('CCTV-6'))
})

test('dedupKey 保留 CCTV-5+ 与同名跨分组的频道', () => {
  assert.notStrictEqual(dedupKey('CCTV-5+'), dedupKey('CCTV-5'))
  assert.notStrictEqual(dedupKey('CCTV-5+ 体育'), dedupKey('CCTV-5'))
  assert.notStrictEqual(dedupKey('北京新闻', '北京'), dedupKey('北京新闻', '上海'))
  assert.notStrictEqual(dedupKey('体育频道', '☘️浙江频道'), dedupKey('体育频道', '上海'))
  assert.strictEqual(dedupKey('体育频道', '☘️浙江频道'), dedupKey('体育频道', '浙江频道'))
})

test('buildLive 不合并 CCTV-5+ 与 CCTV-5，同名不同组各留一条', () => {
  const text = `#EXTM3U
#EXTINF:-1 group-title="央视",CCTV-5
http://a.example/5.m3u8
#EXTINF:-1 group-title="央视",CCTV-5+
http://a.example/5plus.m3u8
#EXTINF:-1 group-title="北京",北京新闻
http://a.example/bj.m3u8
#EXTINF:-1 group-title="上海",北京新闻
http://a.example/sh.m3u8
`
  const { channels } = buildLive([{ name: 'p', text }])
  assert.ok(channels.some((c) => c.name === 'CCTV-5'))
  assert.ok(channels.some((c) => c.name === 'CCTV-5+'))
  assert.strictEqual(channels.filter((c) => c.name === '北京新闻').length, 2)
})

test('urlScore：域名 > IPv4/IPv6 裸 IP，测试令牌降权', () => {
  const domain = urlScore({ url: 'https://a.example/live.m3u8' })
  const ipv4 = urlScore({ url: 'https://1.2.3.4/live.m3u8' })
  const ipv6 = urlScore({ url: 'https://[2001:db8::1]/live.m3u8' })
  assert.ok(domain > ipv4, '域名应比 IPv4 裸 IP 加分')
  assert.ok(domain > ipv6, '域名应比 IPv6 裸 IP 加分')
  assert.ok(ipv4 === ipv6, 'IPv4/IPv6 裸 IP 一视同仁')
  assert.ok(urlScore({ url: 'https://a.example/auth=test' }) < domain)
  assert.ok(urlScore({ url: 'https://a.example/ceshi123.m3u8' }) < urlScore({ url: 'https://a.example/live123.m3u8' }))
})

test('qualityScore 高清优于标清、备用降权', () => {
  assert.ok(qualityScore('湖南卫视4K') > qualityScore('湖南卫视'))
  assert.ok(qualityScore('湖南卫视高清') > qualityScore('湖南卫视标清'))
  assert.ok(qualityScore('翡翠台 backup') < qualityScore('翡翠台'))
})

test('buildLive 按频道去重、保留更优地址、统计自洽', () => {
  const packs = [
    { name: 'p1', text: SAMPLE },
    {
      name: 'p2',
      text: `#EXTM3U
#EXTINF:-1 group-title="☘️浙江频道",浙江卫视
http://better.example/zj.m3u8
#EXTINF:-1 group-title="☘️浙江频道",浙江卫视4K
https://best.example/zj4k.m3u8
`,
    },
  ]
  const { channels, groups, stats } = buildLive(packs, { weights: { p2: 2 } })
  const names = channels.map((c) => c.name)
  // 同分组内的浙江卫视 / 浙江卫视4K 是同一去重键，只留一条
  assert.strictEqual(names.filter((n) => n.startsWith('浙江卫视')).length, 1)
  // 留下的应是画质最高的 4K 那条
  assert.strictEqual(names.find((n) => n.startsWith('浙江卫视')), '浙江卫视4K')
  assert.ok(!names.includes('2026-08-27 14:06:22'))
  assert.strictEqual(stats.channels, channels.length)
  assert.strictEqual(stats.input, 6)
  assert.ok(stats.dup >= 2)
  assert.deepStrictEqual(groups, [...new Set(channels.map((c) => c.group))])
})

test('toM3U / toTXT 输出格式能被下游解析回同样频道', () => {
  const { channels } = buildLive([{ name: 'p', text: SAMPLE }])
  const m3u = toM3U(channels)
  assert.ok(m3u.startsWith('#EXTM3U'))
  const back = parseM3U(m3u, 'x')
  assert.deepStrictEqual(back.map((c) => c.name), channels.map((c) => c.name))

  const txt = toTXT(channels)
  const lines = txt.trim().split('\n')
  const genre = lines.filter((l) => l.endsWith(',#genre#'))
  assert.ok(genre.length >= 1)
  // 名称里不能残留逗号，否则会被下游 indexOf(',') 切错
  for (const l of lines.filter((x) => !x.endsWith(',#genre#'))) {
    assert.strictEqual(l.split(',').length, 2)
  }
})

test('evaluateGate 单日跌幅与历史峰值基线', () => {
  assert.strictEqual(evaluateGate({ okCount: 5, channelCount: 1000, prevCount: 1000, history: [] }).ok, true)
  assert.strictEqual(evaluateGate({ okCount: 1, channelCount: 1000, history: [] }).ok, false)
  assert.strictEqual(evaluateGate({ okCount: 5, channelCount: 700, prevCount: 1000, history: [] }).ok, false)
  // 温水煮青蛙：单日只跌 10%，但相对近 7 次峰值 1000 已跌破 60%
  const g = evaluateGate({ okCount: 5, channelCount: 550, prevCount: 600, history: [{ date: '2026-01-01', count: 1000 }] })
  assert.strictEqual(g.ok, false)
  assert.ok(g.reasons.some((r) => r.includes('峰值')))
})

test('isGeoBlockedOrOverseas 剔除锁区/境外频道，不误伤国内台', () => {
  const ch = (name, group = '', url = 'http://cn.example/a.m3u8') => ({ name, group, url })
  for (const x of [
    ch('Baicheng TV [Geo-blocked]'),
    ch('Hunan News Channel [Geo-blocked]'),
    ch('CCTV4美洲'),
    ch('CCTV4欧洲'),
    ch('翡翠台北美版'),
    ch('BBC'),
    ch('CNN'),
    ch('RT News（英语国际）'),
    ch('RT Doc-Русский（俄语纪录）'),
    ch('NHK World'),
    ch('Bloomberg Asia'),
    ch('FIFA+'),
    ch('VoA TV China (1080p)'),
    ch('台湾+', '', 'https://bcovlive-a.akamaihd.net/rce33/abc/ap-northeast-1/1.m3u8'),
    ch('Fashion TV', '', 'https://i.mjh.nz/SamsungTVPlus/GBBC123.m3u8'),
  ]) {
    assert.strictEqual(isGeoBlockedOrOverseas(x), true, `应剔除：${x.name}`)
  }
  for (const x of [
    ch('CCTV-4 中文国际'),
    ch('CCTV-4K 超高清'),
    ch('CGTN'),
    ch('湖南卫视'),
    ch('翡翠台'),
    ch('港台电视31'),
    ch('上海外语'),
    ch('BRTV国际频道'),
    ch('湖南国际频道'),
    ch('浙江国际'),
    ch('NewTV 海外剧场'),
    ch('1905电影网'),
    ch('China Weather Channel (576p) [Not 24/7]'),
    ch('Chuzhou News Channel (1080p)'),
    ch('Anhui TV (1080p)', '', 'https://restream.pdtvhd.com/memfs/abc.m3u8'),
  ]) {
    assert.strictEqual(isGeoBlockedOrOverseas(x), false, `应保留：${x.name}`)
  }
})

test('buildLive 过滤境外频道并统计 geo 数', () => {
  const text = `#EXTM3U
#EXTINF:-1 group-title="央视",CCTV-4 中文国际
http://a.example/cctv4.m3u8
#EXTINF:-1 group-title="央视",CCTV4美洲
http://a.example/cctv4am.m3u8
#EXTINF:-1 group-title="其他",BBC
https://i.mjh.nz/SamsungTVPlus/GBBD8000016N.m3u8
#EXTINF:-1 group-title="其他",Hunan News Channel [Geo-blocked]
http://a.example/hn.m3u8
#EXTINF:-1 group-title="湖南",湖南卫视
http://a.example/hnws.m3u8
`
  const { channels, stats } = buildLive([{ name: 'p', text }])
  assert.deepStrictEqual(channels.map((c) => c.name), ['CCTV-4 中文国际', '湖南卫视'])
  assert.strictEqual(stats.geo, 3)
})

test('probeChannels 关闭时全部跳过；成功率 < 30% 时 fail-open 全部保留', async () => {
  const channels = Array.from({ length: 5 }, (_, i) => ({ name: 'ch' + i, url: `http://x/${i}`, candidates: [`http://x/${i}`] }))
  const skipped = await probeChannels(channels, { LIVE_PROBE: '0' })
  assert.strictEqual(skipped.channels.length, 5)
  assert.strictEqual(skipped.stats.skipped, 5)

  // 直接注入失败的 probe 行为：5 个全失败 ⇒ 判定探活机制故障，全部保留
  // 注意 aggregate_live.js 持有模块引用，必须改同一个对象才能生效
  const probeModule = require('../lib/live-probe')
  const original = probeModule.probeStream
  probeModule.probeStream = async () => ({ ok: false, reason: 'ENOTFOUND' })
  try {
    const failOpen = await probeChannels(channels, { LIVE_PROBE: '1', LIVE_PROBE_CONCURRENCY: '2' })
    assert.strictEqual(failOpen.channels.length, 5)
    assert.strictEqual(failOpen.stats.failOpen, true)
    assert.strictEqual(failOpen.stats.skipped, 5)
  } finally {
    probeModule.probeStream = original
  }
})

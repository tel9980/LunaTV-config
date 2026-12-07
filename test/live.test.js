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
  buildLive,
  toM3U,
  toTXT,
} = require('../lib/live')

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
#EXTINF:-1 group-title="浙江",浙江卫视
http://better.example/zj.m3u8
#EXTINF:-1 group-title="浙江",浙江卫视4K
https://best.example/zj4k.m3u8
`,
    },
  ]
  const { channels, groups, stats } = buildLive(packs, { weights: { p2: 2 } })
  const names = channels.map((c) => c.name)
  // 浙江卫视 / 浙江卫视高清 / 浙江卫视4K 是同一去重键，只留一条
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
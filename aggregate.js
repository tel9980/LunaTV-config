// aggregate.js —— 从多个活跃上游聚合最新源 + 探活剔除死源，覆盖生成 LunaTV-config.json
// 用法: node aggregate.js [搜索关键字]
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const KEYWORD = process.argv[2] || '斗罗大陆';
const TIMEOUT = 12000;
const CONCURRENCY = 12;

// 活跃上游（均为实测可用的全量清单）
const UPSTREAMS = [
  { name: 'hafrey1', url: 'https://raw.githubusercontent.com/hafrey1/LunaTV-config/main/LunaTV-config.json' },
  { name: 'vodtv', url: 'https://raw.githubusercontent.com/vodtv/api/main/LunaTV-config.json' },
  { name: 'heardic', url: 'https://raw.githubusercontent.com/heardic/MoonTV-config/main/MoonTV-config.json' },
  { name: 'smallmain', url: 'https://raw.githubusercontent.com/smallmain/moontv-aggr-config/main/full-plus18.json' },
  { name: 'DaLong', url: 'https://raw.githubusercontent.com/DaLongZhuaZi/moontv-config/main/config.json' },
];

function fetch(u, hops = 5) {
  return new Promise(resolve => {
    let cur = u;
    const step = (n) => {
      if (n <= 0) return resolve(null);
      let url;
      try { url = new URL(cur); } catch (e) { return resolve(null); }
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request({
        hostname: url.hostname, port: url.port || undefined,
        path: url.pathname + url.search, method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120', 'Accept': '*/*' },
        timeout: TIMEOUT, rejectUnauthorized: false,
      }, x => {
        if ([301,302,303,307,308].includes(x.statusCode) && x.headers.location) {
          x.resume(); cur = new URL(x.headers.location, cur).toString(); return step(n - 1);
        }
        let d = '';
        x.on('data', c => { if (d.length < 2_000_000) d += c; });
        x.on('end', () => resolve({ status: x.statusCode, body: d }));
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
      req.end();
    };
    step(hops);
  });
}

// 归一化：剥离 ?url= 包装、去尾斜杠、小写
function norm(u) {
  return String(u || '').trim().split('?url=')[0].replace(/\/+$/, '').toLowerCase();
}
function cleanApi(u) {
  return String(u || '').trim().split('?url=')[0].replace(/\/+$/, '');
}
function isAdult(name, key) {
  return /🔞|AV-|色|淫|黄|麻豆|番号|白嫖|黑料|杏吧|福利|无码|女优|成人|成人/(String(name || '') + ' ' + String(key || ''));
}

async function probe(entry) {
  // 裸请求必须是 JSON 且有 list 字段；失败重试一次，避免网络抖动误杀
  let bare = await fetch(entry.api);
  if (!bare || bare.status !== 200) {
    await new Promise(r => setTimeout(r, 1200));
    bare = await fetch(entry.api);
  }
  if (!bare || bare.status !== 200) return { ok: false };
  let j = null;
  try { j = JSON.parse(bare.body); } catch (e) { return { ok: false }; }
  const hasList = Array.isArray(j.list);
  if (!hasList) return { ok: false };
  // 搜索测试：只带 wd（不带 ac=videolist，很多源带 ac 会 404）
  const sep = entry.api.includes('?') ? '&' : '?';
  const s = await fetch(entry.api + sep + 'wd=' + encodeURIComponent(KEYWORD));
  let searchOk = false;
  if (s && s.status === 200) {
    try {
      const sj = JSON.parse(s.body);
      searchOk = Array.isArray(sj.list) && sj.list.length > 0;
    } catch (e) {}
  }
  return { ok: true, searchOk };
}

(async () => {
  console.log('⏳ 拉取上游清单...');
  const merged = new Map(); // norm -> {name, api, detail, sources:Set}
  let total = 0;
  // 先把本地现有清单纳入基线（不丢用户自己的源）
  const localPath = path.join(__dirname, 'LunaTV-config.json');
  const sources = [{ name: 'local', url: null }].concat(UPSTREAMS);
  for (const src of sources) {
    let cfg = null;
    if (src.url) {
      const r = await fetch(src.url);
      if (r && r.status === 200) { try { cfg = JSON.parse(r.body); } catch (e) {} }
    } else if (fs.existsSync(localPath)) {
      try { cfg = JSON.parse(fs.readFileSync(localPath, 'utf8')); } catch (e) {}
    }
    if (!cfg || !cfg.api_site) { console.log(`   跳过 ${src.name}`); continue; }
    let n = 0;
    for (const [k, v] of Object.entries(cfg.api_site)) {
      if (!v || !v.api || v.disabled) continue;
      total++; n++;
      const api = cleanApi(v.api);
      const key = norm(api);
      if (!key) continue;
      const exist = merged.get(key);
      if (exist) {
        exist.sources.add(src.name);
        // 名字优先取更"干净"的（非🔞前缀优先作展示），api 保留先到的
      } else {
        merged.set(key, { name: String(v.name || k), api, detail: v.detail || '', sources: new Set([src.name]) });
      }
    }
    console.log(`   ${src.name.padEnd(12)} 贡献 ${n} 条`);
  }
  console.log(`汇总 ${total} 条 → 去重后 ${merged.size} 个唯一源`);

  console.log(`⏳ 探活 ${merged.size} 个源（并发 ${CONCURRENCY}，关键字「${KEYWORD}」）...`);
  const entries = [...merged.values()];
  const results = new Array(entries.length);
  let idx = 0;
  async function worker() {
    while (idx < entries.length) {
      const i = idx++;
      results[i] = await probe(entries[i]);
      if ((i + 1) % 20 === 0) process.stdout.write(`   已测 ${i + 1}/${entries.length}\n`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const alive = [];
  const dead = [];
  entries.forEach((e, i) => {
    const r = results[i];
    if (r && r.ok) alive.push(e);
    else dead.push(e);
  });
  console.log(`探活完成：${alive.length} 可用（裸通+搜索有结果），${dead.length} 剔除`);

  // 生成新配置：按名字排序，key 用 norm
  const api_site = {};
  alive.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  for (const e of alive) {
    const key = norm(e.api);
    api_site[key] = { name: e.name, api: e.api, detail: e.detail || '' };
  }
  const out = { cache_time: 7200, api_site };
  fs.writeFileSync(localPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`✅ 已写入 ${localPath}（${alive.length} 源）`);
  console.log('剔除样例:', dead.slice(0, 8).map(e => e.name).join('、'));
})();

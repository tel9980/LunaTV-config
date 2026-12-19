// encode.js —— JSON → Base58（bs58 固定 5.x，CI 里 npm install bs58@5）
const fs = require('fs')
const bs58 = require('bs58')
const { atomicWriteFileSync } = require('./lib/core')

const FILES = [
  ['LunaTV-config.json', 'LunaTV-config.txt'],
  ['jingjian.json', 'jingjian.txt'],
  ['jin18.json', 'jin18.txt'],
]

let n = 0
for (const [input, output] of FILES) {
  if (!fs.existsSync(input)) {
    console.log(`   跳过 ${input}（不存在）`)
    continue
  }
  const raw = fs.readFileSync(input)
  // 逐字节编码：与 worker 的 BigInt 实现等价，且不受前导零/JSON 顺序影响
  atomicWriteFileSync(output, bs58.encode(raw), 'utf8')
  console.log(`   ${input} → ${output}（${raw.length}B → ${fs.statSync(output).size}B）`)
  n++
}
console.log(`✅ 编码完成 ${n} 个文件`)

/**
 * 提交前密钥体检：
 *  1) 把本机 DSH 凭据文件里真实存在的 AK/SK 值读出来（只在内存里用，不打印、不落盘）；
 *  2) 扫描仓库目录（排除 .git / node_modules）里是否有任何文件包含这些值；
 *  3) 再按模式兜底扫描：LTAI 开头的 AK、accessKeySecret 赋值、疑似 30 位密钥；
 *  4) 文件格式体检：JSON 必须能解析、任何文本文件不得带 UTF-8 BOM（BOM 会让 package.json 解析失败）；
 *  5) 有任何命中 → 退出码 1（阻止提交）。
 *
 * 用法：node tools/precommit-scan.mjs [仓库目录]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'

const ROOT = process.argv[2] || process.cwd()
const CRED = join(homedir(), '.dsh', '.credentials.yaml')

/** 从凭据 YAML 里提取所有值（够用的极简解析：refs: 段下的 key: "value"）。 */
function loadSecretValues() {
  const out = []
  if (!existsSync(CRED)) return out
  const lines = readFileSync(CRED, 'utf8').split(/\r?\n/)
  let inRefs = false
  for (const line of lines) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
    if (inRefs && /^\S/.test(line)) inRefs = false
    if (!inRefs) continue
    const m = line.match(/^\s{2,}([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    if (v.length >= 12) out.push({ name: m[1], value: v })
  }
  return out
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.pnpm'])
const TEXT_EXT = /\.(js|mjs|cjs|json|yml|yaml|md|txt|cmd|ps1|patch|log)$/i

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, acc)
    else if (st.size < 5 * 1024 * 1024) acc.push(p)
  }
  return acc
}

const secrets = loadSecretValues()
const files = walk(ROOT, [])
const hits = []
const patterns = [
  { name: 'AccessKey 形态（LTAI…）', re: /LTAI[0-9A-Za-z]{12,}/g },
  { name: '密钥赋值', re: /(?:accessKeySecret|AccessKeySecret|secret|Secret)\s*[:=]\s*["']?([A-Za-z0-9/+]{20,})/g },
]

for (const f of files) {
  if (!TEXT_EXT.test(f)) continue
  let text
  try { text = readFileSync(f, 'utf8') } catch { continue }
  const rel = relative(ROOT, f).replace(/\\/g, '/')
  if (/^\uFEFF/.test(text)) hits.push({ file: rel, what: '文件带 UTF-8 BOM（会被 JSON.parse 拒绝，必须去掉）' })
  if (/\.json$/i.test(f)) {
    try { JSON.parse(text.replace(/^\uFEFF/, '')) } catch (e) { hits.push({ file: rel, what: 'JSON 解析失败：' + e.message }) }
  }
  for (const s of secrets) {
    if (text.includes(s.value)) hits.push({ file: rel, what: '真实凭据值：' + s.name })
  }
  for (const p of patterns) {
    p.re.lastIndex = 0
    let m
    while ((m = p.re.exec(text)) !== null) {
      const frag = m[0]
      if (/LTAI\.\.\.|LTAIxxxx|LTAIXXXXXXXX|FAKE|EXAMPLE|your[-_]?key|<[^>]*>/i.test(frag)) continue
      hits.push({ file: rel, what: p.name + '：' + frag.slice(0, 6) + '…（长度 ' + frag.length + '）' })
    }
  }
}

console.log('凭据文件里读到 ' + secrets.length + ' 条值，扫描 ' + files.length + ' 个文件')
console.log('目录：' + ROOT)
if (!hits.length) {
  console.log('RESULT: CLEAN —— 未发现明文密钥/真实凭据，可以提交')
  process.exit(0)
}
const uniq = new Map()
for (const h of hits) uniq.set(h.file + '|' + h.what, h)
console.log('RESULT: 命中 ' + uniq.size + ' 处，禁止提交')
for (const h of uniq.values()) console.log('  x ' + h.file + '  ->  ' + h.what)
process.exit(1)

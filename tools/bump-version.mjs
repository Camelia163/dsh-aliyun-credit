/**
 * 统一的版本号写回脚本（避免 PowerShell 写文件带入 BOM 或换行/编码问题）。
 *
 * 用法：
 *   node tools/bump-version.mjs 1.9.5      # 指定新版本
 *   node tools/bump-version.mjs patch      # 1.9.4 -> 1.9.5
 *   node tools/bump-version.mjs minor      # 1.9.4 -> 1.10.0
 *   node tools/bump-version.mjs major      # 1.9.4 -> 2.0.0
 *   node tools/bump-version.mjs --check    # 只检查 package.json / README 版本是否一致、有无 BOM
 *
 * 会做三件事：
 *  1) package.json：JSON.parse 校验后重新序列化（2 空格缩进 + 结尾换行，UTF-8 无 BOM）；
 *  2) README.md 顶部「> 当前版本 **vX.Y.Z**」同步成新版本；
 *  3) 写回后再读一遍，断言首字节不是 BOM、JSON 能解析、两处版本一致。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '..')
const PKG = join(ROOT, 'package.json')
const README = join(ROOT, 'README.md')
const BOM = '\uFEFF'
const SEMVER = /^\d+\.\d+\.\d+$/

function fail(msg) {
  console.error('失败：' + msg)
  process.exit(1)
}

function readText(file) {
  const raw = readFileSync(file, 'utf8')
  return raw.startsWith(BOM) ? raw.slice(1) : raw
}

function readPkg() {
  const text = readText(PKG)
  try {
    return JSON.parse(text)
  } catch (e) {
    fail('package.json 不是合法 JSON：' + e.message)
  }
}

function nextVersion(current, arg) {
  if (SEMVER.test(arg)) return arg
  const [major, minor, patch] = current.split('.').map(Number)
  if (arg === 'patch') return `${major}.${minor}.${patch + 1}`
  if (arg === 'minor') return `${major}.${minor + 1}.0`
  if (arg === 'major') return `${major + 1}.0.0`
  fail('参数应为 x.y.z 或 patch/minor/major/--check，收到：' + (arg || '(空)'))
}

function readmeVersion(text) {
  const m = text.match(/当前版本 \*\*v(\d+\.\d+\.\d+)\*\*/)
  return m ? m[1] : null
}

function assertClean(label, pkgVersion, readmeVersionText) {
  const bytes = readFileSync(PKG)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    fail('写回后 ' + label + ' 仍是带 BOM 的文件')
  }
  const verify = JSON.parse(readFileSync(PKG, 'utf8'))
  if (verify.version !== pkgVersion) fail(label + ' 版本写回不一致')
  if (readmeVersionText !== null && readmeVersionText !== pkgVersion) {
    fail('README 版本 v' + readmeVersionText + ' 与 package.json ' + pkgVersion + ' 不一致')
  }
}

const arg = process.argv[2]
const pkg = readPkg()
const readmeText = readText(README)

if (arg === '--check') {
  const rv = readmeVersion(readmeText)
  const bytes = readFileSync(PKG)
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  console.log('package.json 版本：' + pkg.version)
  console.log('README 版本：' + (rv ? 'v' + rv : '(未找到)'))
  console.log('package.json BOM：' + (hasBom ? '有（必须修复）' : '无'))
  if (hasBom) fail('package.json 带 BOM')
  if (!rv) fail('README 里找不到「> 当前版本 **vX.Y.Z**」')
  if (rv !== pkg.version) fail('两处版本不一致')
  console.log('RESULT: OK —— 版本一致且无 BOM')
  process.exit(0)
}

const version = nextVersion(pkg.version, arg)
if (version === pkg.version) console.log('版本已经是 ' + version + '，仅做规范化写回')

pkg.version = version
writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

let updatedReadme = readmeText
const rv = readmeVersion(readmeText)
if (rv) {
  updatedReadme = readmeText.replace(/当前版本 \*\*v\d+\.\d+\.\d+\*\*/, '当前版本 **v' + version + '**')
  writeFileSync(README, updatedReadme, 'utf8')
} else {
  console.warn('提示：README 顶部的「> 当前版本 **vX.Y.Z**」没找到，未改动 README，请手工补一行。')
}

assertClean('package.json', version, readmeVersion(updatedReadme))
console.log('已写入版本 ' + version + '（package.json' + (rv ? ' + README' : '') + '，UTF-8 无 BOM）')
console.log('下一步：在 docs/TECHNICAL.md 的「版本记录」补一行 v' + version + '，再运行 npm run scan && git commit。')

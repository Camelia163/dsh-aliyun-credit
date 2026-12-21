/**
 * 抓取次年《国务院办公厅关于××年部分节假日安排的通知》，抽成日期草稿。
 *
 * 用法：
 *   node tools/fetch-holidays.mjs --year 2028
 *   node tools/fetch-holidays.mjs --year 2028 --url https://www.gov.cn/zhengce/content/...
 *   node tools/fetch-holidays.mjs --year 2028 --write     # 写入草稿（confirmed=false，界面上标「未确认」）
 *
 * 说明：
 * - 只抓取、不改正式表；核对无误后在插件「设置 → 节假日 → 导入节假日」里粘贴原文并保存。
 * - 国务院办公厅一般每年 11 月前后发布次年安排；11 月 20 日前没抓到属正常。
 * - 网络受限或页面改版时，脚本会给出明确提示，改用「手动复制正文粘贴」即可，不依赖本脚本。
 */
import { extractDates, loadHolidayDoc, saveHolidayDoc, setYear } from '../lib/holidays.js'

function argOf(name, dflt) {
  const i = process.argv.indexOf('--' + name)
  if (i === -1) return dflt
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

const year = Number(argOf('year', new Date().getFullYear() + 1))
const urlArg = argOf('url', null)
const wantWrite = !!argOf('write', false)
const timeoutMs = Number(argOf('timeout', 15000))

if (!Number.isInteger(year) || year < 2024 || year > 2100) {
  console.error('年份不合法：' + String(argOf('year', '')))
  console.error('用法：node tools/fetch-holidays.mjs --year 2028 [--url 通知地址] [--write]')
  process.exit(2)
}

const TITLE = '国务院办公厅关于' + year + '年部分节假日安排的通知'

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

async function get(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-aliyun-credit holidays fetcher',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    })
    return { ok: r.ok, status: r.status, text: await r.text(), url: r.url || url }
  } finally {
    clearTimeout(timer)
  }
}

/** 在搜索结果页里找 gov.cn 的通知链接。 */
function pickGovLinks(html) {
  const out = []
  const re = /https?:\/\/[^"'\s<>]*(?:gov\.cn)[^"'\s<>]*/g
  let m
  while ((m = re.exec(html))) {
    const u = m[0].replace(/[),.。]+$/, '')
    if (!out.includes(u)) out.push(u)
  }
  return out.filter((u) => !/\.(jpg|png|gif|css|js)$/i.test(u)).slice(0, 8)
}

async function main() {
  const candidates = []
  if (urlArg && urlArg !== true) candidates.push(String(urlArg))
  else {
    const q = encodeURIComponent(TITLE)
    candidates.push('https://www.bing.com/search?q=' + q)
    candidates.push('https://cn.bing.com/search?q=' + q)
  }

  const visited = new Set()
  const queue = candidates.slice()
  const pages = []
  while (queue.length && pages.length < 6) {
    const u = queue.shift()
    if (visited.has(u)) continue
    visited.add(u)
    process.stdout.write('GET ' + u + ' … ')
    let r
    try {
      r = await get(u)
    } catch (err) {
      console.log('失败（' + String((err && err.message) || err) + '）')
      continue
    }
    console.log(r.status)
    if (!r.ok) continue
    const text = stripHtml(r.text)
    pages.push({ url: r.url, text })
    if (/部分节假日安排的通知/.test(text) && new RegExp(String(year) + '年').test(text) && /放假/.test(text)) {
      const ex = extractDates(text, year)
      if (ex.days.length >= 7) return { url: r.url, text, ex }
    }
    if (/bing\.com/.test(u)) for (const link of pickGovLinks(r.text)) if (!visited.has(link)) queue.push(link)
  }

  /* 兜底：只认 gov.cn 的正文页，且天数达到法定节假日量级（≥7）才算数，防止把搜索结果摘要里的日期当正文 */
  for (const p of pages) {
    if (!/gov\.cn/.test(p.url)) continue
    const ex = extractDates(p.text, year)
    if (ex.days.length >= 7) return { url: p.url, text: p.text, ex }
  }
  return null
}

const res = await main()
if (!res) {
  console.error('')
  console.error('没有抓到 ' + year + ' 年的节假日通知。')
  console.error('可尝试：')
  console.error('  1) 手动打开 https://www.gov.cn/ 搜索「' + TITLE + '」，把正文复制到插件「设置 → 节假日 → 导入节假日」里保存；')
  console.error('  2) 已知地址时：node tools/fetch-holidays.mjs --year ' + year + ' --url <通知链接>。')
  console.error('（国务院办公厅一般在每年 11 月前后发布次年安排，过早运行抓不到是正常的。）')
  process.exit(1)
}

const { url, text, ex } = res
console.log('')
console.log('来源：' + url)
const docNo = (text.match(/国办发明电〔\d{4}〕\d+号/) || [''])[0]
if (docNo) console.log('文号：' + docNo)
console.log('识别到 ' + ex.days.length + ' 天：' + ex.days.join('、'))
if (ex.warnings.length) console.log('提示：' + ex.warnings.join('；'))

if (wantWrite) {
  const doc = loadHolidayDoc()
  const out = setYear(doc, year, {
    days: ex.days,
    source: '自动抓取 ' + url,
    docNo,
    confirmed: false,
    fetchedAt: new Date().toISOString(),
    note: '抓取草稿，需人工核对',
  })
  if (!out.ok) {
    console.error('写入草稿失败：' + out.error)
    process.exit(1)
  }
  saveHolidayDoc(doc)
  console.log('已写入草稿（未确认）。请到插件设置页核对后再保存。')
} else {
  console.log('')
  console.log('未写入。核对无误后，加 --write 写入草稿，或在插件设置页粘贴正文保存。')
}

/**
 * 年度法定节假日表（外部数据，优先于 schedule.js 的内置表）。
 *
 * 为什么单独存：国务院办公厅每年 11 月前后发布次年《关于××年部分节假日安排的通知》，
 * 内置表只能覆盖写代码时已公布的年份。把“每年公布一次”的数据放到用户目录，
 * 既能手动粘贴通知导入，也能由抓取脚本生成草稿、确认后写入。
 *
 * 文件：$DSH_HOME/.dsh-aliyun-credit-holidays.json
 * 结构：{ v: 1, updatedAt, years: { "2028": { days: ["2028-01-01", ...], source, docNo, confirmed, fetchedAt, note } } }
 *
 * 只存“放假日”（全天按闲时）。调休补班日不需要：按计费规则，周末（含补班日）本来就全天闲时。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const HOLIDAY_FILE = '.dsh-aliyun-credit-holidays.json'
export const HOLIDAY_MIN_YEAR = 2024
export const HOLIDAY_MAX_YEAR = 2100

export function holidaysPath(home) {
  const h = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(h, HOLIDAY_FILE)
}

const pad2 = (n) => String(n).padStart(2, '0')

function validYear(year) {
  const y = Number(year)
  return Number.isInteger(y) && y >= HOLIDAY_MIN_YEAR && y <= HOLIDAY_MAX_YEAR ? y : null
}

/** 该年该月有多少天（北京时间无关，纯日历）。 */
export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * 把各种写法统一成该年的 'YYYY-MM-DD' 数组：接受 'YYYY-MM-DD' 或 'MM-DD'。
 * 去掉非法日期（2 月 30 日之类）、去重、升序。
 */
export function normDays(year, list) {
  const y = validYear(year)
  if (!y) return []
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || '').trim()
    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
    let yy = 0
    let mo = 0
    let dd = 0
    if (m) {
      yy = Number(m[1])
      mo = Number(m[2])
      dd = Number(m[3])
    } else if ((m = /^(\d{1,2})-(\d{1,2})$/.exec(s))) {
      yy = y
      mo = Number(m[1])
      dd = Number(m[2])
    } else continue
    if (yy !== y) continue
    if (mo < 1 || mo > 12) continue
    if (dd < 1 || dd > daysInMonth(y, mo)) continue
    const key = y + '-' + pad2(mo) + '-' + pad2(dd)
    if (!out.includes(key)) out.push(key)
  }
  return out.sort()
}

/** 该年的法定节假日，转成 schedule.js 用的 'MM-DD' 列表。 */
export function monthDayList(year, list) {
  return normDays(year, list).map((s) => s.slice(5))
}

function emptyDoc() {
  return { v: 1, updatedAt: null, years: {} }
}

function cleanEntry(year, raw) {
  if (!raw || typeof raw !== 'object') return null
  const y = validYear(year)
  if (!y) return null
  const days = normDays(y, raw.days)
  if (!days.length) return null
  return {
    days,
    source: String(raw.source || '').slice(0, 200),
    docNo: String(raw.docNo || '').slice(0, 80),
    confirmed: raw.confirmed !== false,
    fetchedAt: String(raw.fetchedAt || ''),
    note: String(raw.note || '').slice(0, 300),
  }
}

/** 读文件；不存在或损坏时返回空文档（不让坏文件影响计费判断）。 */
export function loadHolidayDoc(home) {
  const file = holidaysPath(home)
  if (!existsSync(file)) return emptyDoc()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || !raw.years) return emptyDoc()
    const doc = emptyDoc()
    for (const [k, v] of Object.entries(raw.years)) {
      const e = cleanEntry(k, v)
      if (e) doc.years[Number(k)] = e
    }
    doc.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
    return doc
  } catch {
    return emptyDoc()
  }
}

export function saveHolidayDoc(doc, home) {
  const file = holidaysPath(home)
  mkdirSync(dirname(file), { recursive: true })
  const out = { v: 1, updatedAt: new Date().toISOString(), years: {} }
  for (const [k, v] of Object.entries((doc && doc.years) || {})) {
    const e = cleanEntry(k, v)
    if (e) out.years[Number(k)] = e
  }
  writeFileSync(file, JSON.stringify(out, null, 2) + '\n', 'utf8')
  return out
}

/** 写入/覆盖某一年的安排。 */
export function setYear(doc, year, entry) {
  const y = validYear(year)
  if (!y) return { ok: false, error: '年份不合法（支持 2024–2100）' }
  const e = cleanEntry(y, entry)
  if (!e) return { ok: false, error: '没有解析到合法日期（应为该年的 YYYY-MM-DD 或 MM-DD）' }
  if (!e.days.length) return { ok: false, error: '该年日期为空' }
  doc.years = doc.years || {}
  doc.years[y] = e
  return { ok: true, entry: e }
}

export function removeYear(doc, year) {
  const y = validYear(year)
  if (!y || !doc.years || !doc.years[y]) return { ok: false, error: '这一年的外部数据不存在' }
  delete doc.years[y]
  return { ok: true }
}

/** 合并成 schedule.js 需要的 { 年: ['MM-DD', ...] } 覆盖表。 */
export function holidayMap(doc) {
  const map = {}
  for (const [k, v] of Object.entries((doc && doc.years) || {})) {
    const y = validYear(k)
    if (!y) continue
    const md = monthDayList(y, v.days)
    if (md.length) map[y] = md
  }
  return map
}

/* ------------------------------------------------------------------ *
 * 从国务院办公厅通知原文里提取放假日
 * ------------------------------------------------------------------ */

const MONTH_DAY = /(\d{1,2})月(\d{1,2})日|至(\d{1,2})月(\d{1,2})日|至(\d{1,2})日|、(\d{1,2})日|(\d{4})-(\d{2})-(\d{2})/g

/** 把全角数字转成半角，避免用户从网页复制到「２０２６年」时识别不到。 */
function halfWidthDigits(text) {
  return String(text || '').replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

/**
 * 从通知正文里识别它说的是哪一年的安排。优先认标题里的「关于××××年部分节假日安排的通知」，
 * 其次认「××××年节假日安排」这类表述，再退到显式 ISO 日期 /「××××年×月×日」。
 * 注意：只认年份，不把通知落款、文号里的年份（如「国办发明电〔2025〕7号」）当依据。
 */
export function detectYear(text) {
  const src = halfWidthDigits(text)
  const patterns = [
    /关于\s*((?:19|20)\d{2})\s*年\s*(?:部分)?\s*节假日(?:\s*安排)?\s*的?\s*通知/,
    /((?:19|20)\d{2})\s*年\s*(?:部分)?\s*节假日\s*(?:安排|放假)/,
    /^\s*((?:19|20)\d{2})\s*年\s*(?:部分)?\s*(?:节假日|放假)/m,
    /((?:19|20)\d{2})\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*[（(]?[^。\n]{0,30}?(?:放假|休息)/,
  ]
  for (const re of patterns) {
    const m = re.exec(src)
    if (m) {
      const y = validYear(Number(m[1]))
      if (y) return y
    }
  }
  const iso = /(?:^|[^\d])((?:19|20)\d{2})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/.exec(src)
  return iso ? validYear(Number(iso[1])) : null
}

/**
 * 去掉「×月×日上班」这类调休补班子句：只提取放假日，不把补班日混进来。
 * 按句号/分号/换行分句，再按逗号分小句；带「上班」且不含「放假」的小句丢弃。
 * 像「1月1日至3日放假，1月4日上班」这样同句混写也能正确处理。
 */
function stripWorkdayClauses(text) {
  return String(text || '')
    .split(/([。；;\n])/)
    .map((sentence) => {
      if (!sentence || /^[。；;\n]$/.test(sentence)) return sentence
      return sentence
        .split(/([，,])/)
        .filter((part) => !(/(?:上班|工作日)/.test(part) && !/放假|休息/.test(part)))
        .join('')
    })
    .join('')
}

/**
 * 从一段中文通知里解析放假日。支持：
 *   「元旦：1月1日放假1天」            → 01-01
 *   「春节：1月28日至2月4日放假」       → 01-28 … 02-04
 *   「清明节：4月4日、5日、6日放假」     → 04-04 04-05 04-06
 *   「国庆节：10月1日至7日放假调休」     → 10-01 … 10-07
 *   以及直接写 2028-01-01 的日期。
 *
 * 年份可以留空：会从通知标题自动识别；如果填了年份但正文标题写的是另一年，以正文标题为准
 * （yearCorrected=true），避免把 2026 年的通知错存到 2028 年名下。
 *
 * 返回 { year, detectedYear, requestedYear, yearSource: 'input'|'text'|null, yearCorrected,
 *        days: ['2028-01-01', ...], warnings: [...] }，不做联网。
 */
export function extractDates(text, year) {
  const raw = halfWidthDigits(text)
  const requested = validYear(year)
  const requestedOk = Number.isInteger(Number(year)) && Number(year) >= HOLIDAY_MIN_YEAR && Number(year) <= HOLIDAY_MAX_YEAR
  const detected = detectYear(raw)
  const y = detected || requested
  const yearSource = y ? (detected ? 'text' : 'input') : null
  const yearCorrected = !!(requested && detected && requested !== detected)
  const meta = {
    year: y || null,
    detectedYear: detected,
    requestedYear: requestedOk ? Number(year) : null,
    yearSource,
    yearCorrected,
  }
  if (!raw.trim()) return { ...meta, days: [], warnings: ['内容为空，请先粘贴节假日通知原文'] }
  if (!y) {
    return {
      ...meta,
      days: [],
      warnings: ['请在年份里填 2024–2100 年，或保留通知标题（如「关于2026年部分节假日安排的通知」）让系统自动识别'],
    }
  }
  const out = []
  const warnings = []
  // 只保留放假相关的子句；「×月×日上班」是调休补班日，不属于放假日。
  let src = stripWorkdayClauses(raw)
  // 落款「2025年11月4日」、文号等写明了别的年份的中文日期不参与本年度提取，
  // 避免把落款月份日期误当成下一年的放假日。
  src = src.replace(/((?:19|20)\d{2})\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/g, (whole, yy) => (Number(yy) === y ? whole : ' '))

  const push = (mo, dd) => {
    if (mo < 1 || mo > 12) { warnings.push(mo + ' 月不存在'); return }
    if (dd < 1 || dd > daysInMonth(y, mo)) { warnings.push(mo + ' 月 ' + dd + ' 日不存在'); return }
    const key = y + '-' + pad2(mo) + '-' + pad2(dd)
    if (!out.includes(key)) out.push(key)
  }

  /* 先展开「2028-05-01 至 2028-05-03」这类全 ISO 区间，后面按单日识别。 */
  src = src.replace(
    /(\d{4})-(\d{2})-(\d{2})\s*(?:至|到|~)\s*(\d{4})-(\d{2})-(\d{2})/g,
    (whole, y1, m1, d1, y2, m2, d2) => {
      if (Number(y1) !== y || Number(y2) !== y) return ' '
      const a = Date.UTC(y, Number(m1) - 1, Number(d1))
      const b = Date.UTC(y, Number(m2) - 1, Number(d2))
      if (!(a <= b) || b - a > 60 * 86400000) return ' '
      const parts = []
      for (let t = a; t <= b; t += 86400000) {
        const dt = new Date(t)
        parts.push(dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate()))
      }
      return ' ' + parts.join('、') + ' '
    },
  )

  let lastMonth = null
  let lastDay = null
  let m
  MONTH_DAY.lastIndex = 0
  while ((m = MONTH_DAY.exec(src))) {
    if (m[1] && m[2]) {
      lastMonth = Number(m[1])
      lastDay = Number(m[2])
      push(lastMonth, lastDay)
    } else if (m[3] && m[4]) {
      /* 至 M 月 D 日：跨月区间 */
      const toM = Number(m[3])
      const toD = Number(m[4])
      if (lastMonth === null) { lastMonth = toM; lastDay = toD; push(toM, toD); continue }
      let mo = lastMonth
      let dd = lastDay
      let guard = 0
      while (guard++ < 40) {
        dd += 1
        if (dd > daysInMonth(y, mo)) { mo += 1; dd = 1 }
        push(mo, dd)
        if (mo === toM && dd === toD) break
      }
      lastMonth = toM
      lastDay = toD
    } else if (m[5]) {
      /* 至 D 日：同月区间 */
      const toD = Number(m[5])
      if (lastMonth === null) { warnings.push('“至 ' + toD + ' 日”前面没有起始日期'); continue }
      let dd = lastDay
      let guard = 0
      while (guard++ < 40) {
        dd += 1
        if (dd > daysInMonth(y, lastMonth)) break
        push(lastMonth, dd)
        if (dd === toD) break
      }
      lastDay = toD
    } else if (m[6]) {
      /* 、D 日：同月继续 */
      const dd = Number(m[6])
      if (lastMonth === null) { warnings.push('“、' + dd + ' 日”前面没有月份'); continue }
      lastDay = dd
      push(lastMonth, dd)
    } else if (m[7] && m[8] && m[9]) {
      /* 显式 YYYY-MM-DD */
      const yy = Number(m[7])
      if (yy !== y) { warnings.push('忽略了其它年份的日期 ' + m[0]); continue }
      lastMonth = Number(m[8])
      lastDay = Number(m[9])
      push(lastMonth, lastDay)
    }
  }

  const days = out.slice().sort()
  if (!days.length) warnings.push('没有识别到任何日期，请检查粘贴的是不是“×月×日”格式')
  return { ...meta, days, warnings }
}

/**
 * 给界面用的年度概况：哪些年份有数据、来自内置还是外部，以及每一天的完整日期。
 * builtin 既可传年份数组（兼容旧调用），也可直接传 schedule.js 的 HOLIDAYS（{年:['MM-DD']}），
 * 这样内置表的 33/29 天也会下发，设置页的日历/名单才不是空的。
 */
export function holidayOverview(doc, builtin, currentYear) {
  const map = holidayMap(doc)
  const table = Array.isArray(builtin) ? {} : (builtin || {})
  const builtinYears = (Array.isArray(builtin) ? builtin : Object.keys(table)).map(Number)
  const years = new Set([...builtinYears, ...Object.keys(map).map(Number)])
  const list = [...years].sort().map((y) => {
    const ext = doc && doc.years && doc.years[y]
    const builtinDays = Array.isArray(table[y]) ? table[y].map((md) => y + '-' + md) : []
    const days = ext ? ext.days.slice() : builtinDays
    return {
      year: y,
      count: ext ? ext.days.length : (builtinDays.length ? builtinDays.length : null),
      external: !!ext,
      builtin: builtinYears.includes(y) && !ext,
      source: ext ? ext.source : '',
      docNo: ext ? ext.docNo : '',
      confirmed: ext ? !!ext.confirmed : true,
      fetchedAt: ext ? ext.fetchedAt : '',
      days,
    }
  })
  return {
    years: list,
    effectiveYears: list.map((x) => x.year),
    currentYear,
    currentCovered: list.some((x) => x.year === currentYear),
  }
}

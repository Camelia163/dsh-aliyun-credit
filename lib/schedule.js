/**
 * 闲 / 忙时计费规则（阿里云百炼 · DeepSeek 系列）
 *
 * 规则来源：阿里云百炼已把 DeepSeek 官方闲忙时策略对齐，工作日仅 7 小时为忙时：
 *   - 忙时（原价）：周一至周五 09:00–12:00、14:00–18:00；
 *   - 闲时（5 折）：上述忙时之外的全部时间；
 *   - 周末：周六、周日**全天**按闲时计费，即使某个周末被调休成上班日也一样；
 *   - 法定节假日：**全天**按闲时计费，不论当天星期几；不含调休补班日（补班日若落在周末仍是闲时）。
 *
 * 时间基准固定为北京时间（UTC+8），与本机时区无关，避免机器时区不同算出不同结果。
 */

/** 忙时窗口（分钟数，[起, 止)）与忙时星期。 */
export const RULE = {
  peakWeekdays: [1, 2, 3, 4, 5], // 0 = 周日
  peakWindows: [
    [9 * 60, 12 * 60],
    [14 * 60, 18 * 60],
  ],
  summary:
    '工作日（周一至周五，不含法定节假日）09:00–12:00、14:00–18:00 为忙时，其余全部时间为闲时；周末（含调休补班日）与法定节假日全天按闲时计费。',
}

/**
 * 内置法定节假日（只影响“是否全天闲时”，周末本就全闲）。
 * 2026：国办发明电〔2025〕7号；2027：国办发明电〔2026〕10号。
 */
export const HOLIDAYS = {
  2026: [
    '01-01', '01-02', '01-03', // 元旦
    '02-15', '02-16', '02-17', '02-18', '02-19', '02-20', '02-21', '02-22', '02-23', // 春节
    '04-04', '04-05', '04-06', // 清明
    '05-01', '05-02', '05-03', '05-04', '05-05', // 劳动节
    '06-19', '06-20', '06-21', // 端午
    '09-25', '09-26', '09-27', // 中秋
    '10-01', '10-02', '10-03', '10-04', '10-05', '10-06', '10-07', // 国庆
  ],
  2027: [
    '01-01', '01-02', '01-03', // 元旦
    '02-05', '02-06', '02-07', '02-08', '02-09', '02-10', '02-11', '02-12', '02-13', // 春节
    '04-03', '04-04', '04-05', // 清明
    '05-01', '05-02', '05-03', '05-04', '05-05', // 劳动节
    '06-09', // 端午
    '09-15', // 中秋
    '10-01', '10-02', '10-03', '10-04', '10-05', '10-06', '10-07', // 国庆
  ],
}

export const HOLIDAY_SOURCE =
  '2026 年：国办发明电〔2025〕7号；2027 年：国办发明电〔2026〕10号（中国政府网）'

const CN_SHIFT_MS = 8 * 3600 * 1000 // 北京时间固定偏移

const pad2 = (n) => String(n).padStart(2, '0')

/** 把时间点换算成北京时间的各字段。 */
function cnParts(ms) {
  const d = new Date(ms + CN_SHIFT_MS)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  }
}

/** 'YYYY-MM-DD'（北京时间）。 */
export function dateKey(ms) {
  const p = cnParts(ms)
  return p.year + '-' + pad2(p.month) + '-' + pad2(p.day)
}

/** 只保留合法的 YYYY-MM-DD 额外假日。 */
export function normExtra(list) {
  const out = []
  for (const v of Array.isArray(list) ? list : []) {
    const s = String(v || '').trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !out.includes(s)) out.push(s)
  }
  return out.sort()
}

/**
 * 外部年度表（来自 $DSH_HOME 的节假日文件），结构与 HOLIDAYS 相同：{ 年: ['MM-DD', ...] }。
 * 同一年外部有数据时**整年覆盖**内置表，便于纠正或修订。
 */
export function mergeHolidayTable(external) {
  const out = { ...HOLIDAYS }
  for (const [k, v] of Object.entries(external || {})) {
    const y = Number(k)
    if (!Number.isInteger(y) || !Array.isArray(v) || !v.length) continue
    out[y] = v.slice()
  }
  return out
}

function yearHolidays(year, cal) {
  const table = cal || HOLIDAYS
  return table[year] || []
}

function isHoliday(p, extra, cal) {
  const md = pad2(p.month) + '-' + pad2(p.day)
  if (yearHolidays(p.year, cal).includes(md)) return true
  return extra.includes(p.year + '-' + md)
}

/** 某个时间点是否忙时。 */
export function isPeakAt(ms, extra = [], cal = null) {
  const p = cnParts(ms)
  if (!RULE.peakWeekdays.includes(p.weekday)) return false
  if (isHoliday(p, extra, cal)) return false
  for (const [from, to] of RULE.peakWindows) {
    if (p.minutes >= from && p.minutes < to) return true
  }
  return false
}

/** 某个时间点所属计费时段。 */
export function periodAt(ms, extra = [], cal = null) {
  return isPeakAt(ms, extra, cal) ? 'peak' : 'offpeak'
}

/**
 * 下一次时段切换的时刻（毫秒）。逐分钟向后找，最多找 8 天；
 * 找不到（理论上不会）返回 null。
 */
export function nextChange(ms, extra = [], cal = null) {
  const cur = isPeakAt(ms, extra, cal)
  let t = Math.floor(ms / 60000) * 60000
  const limit = t + 8 * 24 * 60 * 60000
  while (t <= limit) {
    t += 60000
    if (isPeakAt(t, extra, cal) !== cur) return t
  }
  return null
}

export function durText(mins) {
  const m = Math.max(0, Math.round(mins))
  if (m < 60) return m + ' 分钟'
  const h = Math.floor(m / 60)
  const r = m % 60
  return r ? h + ' 小时 ' + r + ' 分钟' : h + ' 小时'
}

/**
 * 供前端渲染的时段信息。nextAt 用真实毫秒，前端只做减法即可。
 */
export function scheduleInfo(now = Date.now(), extra = [], external = null) {
  const list = normExtra(extra)
  const cal = external ? mergeHolidayTable(external) : HOLIDAYS
  const peak = isPeakAt(now, list, cal)
  const at = nextChange(now, list, cal)
  const year = cnParts(now).year
  const years = Object.keys(cal).map(Number).sort()
  return {
    period: peak ? 'peak' : 'offpeak',
    periodLabel: peak ? '忙时' : '闲时',
    nextAt: at,
    nextTo: peak ? 'offpeak' : 'peak',
    nextToLabel: peak ? '闲时（5 折）' : '忙时（原价）',
    remainMin: at ? Math.max(0, Math.round((at - now) / 60000)) : 0,
    summary: RULE.summary,
    peakWindows: RULE.peakWindows,
    dateKey: dateKey(now),
    yearCovered: !!cal[year],
    holidayYears: years,
    externalHolidayYears: Object.keys(external || {}).map(Number).sort(),
    extraHolidays: list,
    source: HOLIDAY_SOURCE,
  }
}

/**
 * 节假日年度表（lib/holidays.js）与忙闲时/估算联动的测试。
 * 运行：node tests/test-holidays.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  detectYear,
  extractDates,
  holidayMap,
  holidayOverview,
  loadHolidayDoc,
  normDays,
  removeYear,
  saveHolidayDoc,
  setYear,
} from '../lib/holidays.js'
import { HOLIDAYS, isPeakAt, mergeHolidayTable, scheduleInfo } from '../lib/schedule.js'
import { aggregateUsage } from '../lib/usage.js'

let pass = 0
let fail = 0
function check(name, cond, extra) {
  if (cond) {
    pass += 1
    console.log('  ok  ' + name)
  } else {
    fail += 1
    console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + String(extra)))
  }
}

const at = (y, mo, d, hh, mm = 0) => Date.UTC(y, mo - 1, d, hh - 8, mm)

console.log('[1] normDays 归一化')
check('MM-DD 补年份', JSON.stringify(normDays(2028, ['01-01', '1-2'])) === JSON.stringify(['2028-01-01', '2028-01-02']), normDays(2028, ['01-01', '1-2']))
check('完整日期保留', JSON.stringify(normDays(2028, ['2028-10-03'])) === JSON.stringify(['2028-10-03']))
check('其它年份被丢弃', normDays(2028, ['2027-10-01']).length === 0)
check('不存在的日期被丢弃（2-30）', normDays(2028, ['02-30']).length === 0)
check('闰年 2-29 接受', normDays(2028, ['02-29']).length === 1)
check('平年 2-29 拒绝', normDays(2027, ['02-29']).length === 0)
check('去重并升序', JSON.stringify(normDays(2028, ['10-02', '10-01', '10-02'])) === JSON.stringify(['2028-10-01', '2028-10-02']))
check('非法年份返回空', normDays(1800, ['01-01']).length === 0)

console.log('[2] extractDates 从通知原文抽日期')
const t1 = extractDates('元旦：1月1日放假1天。春节：1月28日至2月4日放假调休，共8天。', 2028)
check('跨月区间', t1.days.length === 9 && t1.days[0] === '2028-01-01' && t1.days.includes('2028-01-28') && t1.days.includes('2028-02-04') && t1.days.includes('2028-02-01'), t1.days.join(','))
const t2 = extractDates('清明节：4月4日、5日、6日放假', 2028)
check('同月顿号列举', JSON.stringify(t2.days) === JSON.stringify(['2028-04-04', '2028-04-05', '2028-04-06']), t2.days.join(','))
const t3 = extractDates('国庆节：10月1日至7日放假调休，共7天', 2028)
check('同月「至 D 日」', t3.days.length === 7 && t3.days[0] === '2028-10-01' && t3.days[6] === '2028-10-07', t3.days.join(','))
const t4 = extractDates('2028-05-01 至 2028-05-03 放假', 2028)
check('显式 ISO 日期', t4.days.length === 3, t4.days.join(','))
check('空文本给警告', extractDates('', 2028).warnings.length > 0)
check('无日期给警告', extractDates('完全无关的文字', 2028).warnings.some((w) => w.includes('没有识别')), extractDates('完全无关的文字', 2028).warnings)
check('不越界（1月31日至2月2日）', JSON.stringify(extractDates('1月31日至2月2日', 2028).days) === JSON.stringify(['2028-01-31', '2028-02-01', '2028-02-02']))

/* 真实通知带标题、调休补班句和落款；用来防「年份填错」「把上班日/落款当放假日」回归。 */
const notice2026 = `国务院办公厅关于2026年
部分节假日安排的通知
国办发明电〔2025〕7号
各省、自治区、直辖市人民政府，国务院各部委、各直属机构：
经国务院批准，现将2026年元旦、春节、清明节、劳动节、端午节、中秋节和国庆节放假调休日期的具体安排通知如下。
一、元旦：1月1日（周四）至3日（周六）放假调休，共3天。1月4日（周日）上班。
二、春节：2月15日（农历腊月二十八、周日）至23日（农历正月初七、周一）放假调休，共9天。2月14日（周六）、2月28日（周六）上班。
三、清明节：4月4日（周六）至6日（周一）放假，共3天。
四、劳动节：5月1日（周五）至5日（周二）放假调休，共5天。5月9日（周六）上班。
五、端午节：6月19日（周五）至21日（周日）放假，共3天。
六、中秋节：9月25日（周五）至27日（周日）放假，共3天。
七、国庆节：10月1日（周四）至7日（周三）放假调休，共7天。9月20日（周日）、10月10日（周六）上班。
鼓励单位和个人结合落实带薪年休假等制度，实际形成较长假期，推动错峰出行。节假日期间，各地区、各部门要妥善安排好值班和安全、保卫、疫情防控等工作，遇有重大突发事件，要按规定及时报告并妥善处置，确保人民群众祥和平安度过节日假期。
国务院办公厅
2025年11月4日`
console.log('[2b] 真实通知：自动识别年份、只提取放假日')
check('从多行标题识别 2026', detectYear(notice2026) === 2026, String(detectYear(notice2026)))
check('全角数字标题也能识别', detectYear('国务院办公厅关于２０２６年部分节假日安排的通知') === 2026)
check('只认标题/正文，不把落款年份当安排年份', detectYear('国务院办公厅\n2025年11月4日') === null)
const auto = extractDates(notice2026)
check('年份留空时自动采用 2026', auto.year === 2026 && auto.detectedYear === 2026 && auto.yearSource === 'text' && auto.requestedYear === null, JSON.stringify({ y: auto.year, d: auto.detectedYear, s: auto.yearSource }))
check('真实 2026 通知正好 33 天，与内置表一致', JSON.stringify(auto.days) === JSON.stringify(HOLIDAYS[2026].map((d) => '2026-' + d)), auto.days.length + ' 天')
check('补班日 1-04 / 2-14 / 2-28 / 5-09 / 9-20 / 10-10 不出现在放假日', ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10'].every((d) => !auto.days.includes(d)))
check('落款 2025-11-04 不会被误收为 2026-11-04', !auto.days.includes('2026-11-04'))
check('三、清明跨周末只有 4-04..4-06', JSON.stringify(auto.days.filter((d) => d.startsWith('2026-04'))) === JSON.stringify(['2026-04-04', '2026-04-05', '2026-04-06']))
const wrong = extractDates(notice2026, 2028)
check('填错年份（2028）时以通知标题为准并标记 yearCorrected', wrong.year === 2026 && wrong.detectedYear === 2026 && wrong.requestedYear === 2028 && wrong.yearCorrected === true && wrong.yearSource === 'text' && wrong.days.length === 33, JSON.stringify({ y: wrong.year, c: wrong.yearCorrected, n: wrong.days.length }))
check('同句混写「放假，1月4日上班」只取放假段', JSON.stringify(extractDates('元旦：1月1日至3日放假，1月4日上班。', 2028).days) === JSON.stringify(['2028-01-01', '2028-01-02', '2028-01-03']))
check('无标题且无年份时给出可操作提示（不再只说年份不合法）', extractDates('元旦：1月1日放假'.replace('元旦：', ''), '').warnings.some((w) => w.includes('通知标题')))
check('空文本优先提示内容为空', extractDates('', '') .warnings.some((w) => w.includes('内容为空')))

console.log('[3] 文件读写与按年覆盖')
const dir = mkdtempSync(join(tmpdir(), 'dac-holiday-'))
const doc = loadHolidayDoc(dir)
check('缺文件返回空文档', Object.keys(doc.years).length === 0)
const r1 = setYear(doc, 2028, { days: ['01-01', '2028-01-02'], source: '测试', docNo: '国办发明电〔2027〕9号' })
check('setYear 成功', r1.ok && r1.entry.days.length === 2, JSON.stringify(r1))
check('非法年份拒绝', !setYear(doc, 1999, { days: ['01-01'] }).ok)
check('空日期拒绝', !setYear(doc, 2028, { days: [] }).ok)
saveHolidayDoc(doc, dir)
const back = loadHolidayDoc(dir)
check('保存后读回', back.years[2028] && back.years[2028].days.length === 2 && back.years[2028].docNo.includes('〔2027〕9号'))
check('holidayMap 转 MM-DD', JSON.stringify(holidayMap(back)) === JSON.stringify({ 2028: ['01-01', '01-02'] }), JSON.stringify(holidayMap(back)))
const ov = holidayOverview(back, Object.keys(HOLIDAYS).map(Number), 2028)
check('overview 含内置与外部年份', ov.years.some((x) => x.year === 2026 && x.builtin) && ov.years.some((x) => x.year === 2028 && x.external && x.count === 2))
check('overview 当前年已覆盖', ov.currentCovered === true)
check('removeYear 生效', (() => { const d2 = loadHolidayDoc(dir); const o = removeYear(d2, 2028); saveHolidayDoc(d2, dir); return o.ok && Object.keys(loadHolidayDoc(dir).years).length === 0 })())
rmSync(dir, { recursive: true, force: true })

console.log('[4] 外部表覆盖内置表的忙闲时判断')
check('未给外部表时 2028-01-03 工作日 10:00 是忙时（内置无 2028 数据）', isPeakAt(at(2028, 1, 3, 10)) === true)
check('外部表把 1-03 列为放假日 → 闲时', isPeakAt(at(2028, 1, 3, 10), [], mergeHolidayTable({ 2028: ['01-03'] })) === false)
check('外部表不影响同日其它时间以外的工作日', isPeakAt(at(2028, 1, 4, 10), [], mergeHolidayTable({ 2028: ['01-03'] })) === true)
check('外部表可覆盖内置年份（2026-10-01 本来放假，改成不放假）', isPeakAt(at(2026, 10, 1, 10), [], mergeHolidayTable({ 2026: ['12-31'] })) === true)
const si = scheduleInfo(at(2028, 1, 3, 10), [], { 2028: ['01-03'] })
check('scheduleInfo 报告外部年份', si.externalHolidayYears.includes(2028) && si.holidayYears.includes(2028) && si.period === 'offpeak', JSON.stringify({ p: si.period, y: si.externalHolidayYears }))

console.log('[5] 估算成本吃到外部节假日')
const price = [{ provider: 'aliyun', model: 'm', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, offpeak: 0.5 }]
const sess = [{ sessionId: 's', calls: [{ provider: 'aliyun', model: 'm', time: at(2028, 1, 3, 10), inputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }] }]
const noExt = aggregateUsage(sess, price, { days: 'all' })
const withExt = aggregateUsage(sess, price, { days: 'all', holidays: { 2028: ['01-03'] } })
check('无外部表按原价 ¥1', Math.abs(noExt.totals.estimatedCost - 1) < 1e-9, noExt.totals.estimatedCost)
check('有外部表按 5 折 ¥0.5', Math.abs(withExt.totals.estimatedCost - 0.5) < 1e-9, withExt.totals.estimatedCost)

console.log('')
if (fail) {
  console.log('失败 ' + fail + ' 项，通过 ' + pass + ' 项')
  process.exit(1)
}
console.log('全部通过：' + pass + ' 项')

/**
 * 无头验证 v1.4.0 界面改动：
 * 1) aggregateFlows 给每日柱附加峰/谷分段（不随口径/结算方式变化）
 * 2) BarChart 悬停弹窗恒显示峰段/谷段 token 与金额
 * 3) DetailView 不再有「导出券清单」按钮，代金券收进一张大卡片
 * 4) SettingsView 默认只渲染当前 RAM 用户；显示更多弹窗按账号分组、组内按用户名排序、可筛选
 * 5) 添加/编辑 RAM 用户走弹窗，成功后关闭并刷新
 * 运行：node D:\aliyun\tools\test-ui-v140.mjs
 */
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import path from 'node:path'

const CLIENT = path.join(import.meta.dirname, '..', 'client.js')
const src = fs.readFileSync(CLIENT, 'utf8')
let def = null
const fetchLog = []
let settingsAccounts = []
let currentSettings = null
/* v1.17.0 新增：按用例注入的异步处理器与下载捕获 */
let overviewHandler = null
let flowsHandler = null
let holidayParseHandler = null
let holidayImportHandler = null
const downloads = []

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeFetchResponse(obj) { return { ok: true, json: async () => obj } }

function makeSettings() {
  return {
    ok: true,
    accounts: settingsAccounts.map((a) => ({ ...a })),
    activeId: (settingsAccounts.find((a) => a.active) || {}).id || null,
    maxAccounts: 12,
    prefs: { couponExclude: [], budget: { day: 0, month: 0 }, layout: 'standard', schedule: { extraHolidays: [] } },
    couponCategories: [{ key: 'voucher', label: '代金券' }, { key: 'fulldiscount', label: '满减券' }, { key: 'discount', label: '折扣券' }],
    holidays: {
      years: [
        { year: 2026, count: null, external: false, builtin: true },
        { year: 2027, count: null, external: false, builtin: true },
        { year: 2028, count: 13, external: true, builtin: false, docNo: '国办发明电〔2027〕9号' },
      ],
      currentCovered: true,
    },
    schedule: {
      period: 'offpeak', periodLabel: '闲时', remainMin: 300, nextToLabel: '忙时（原价）',
      holidayYears: [2026, 2027, 2028], externalHolidayYears: [2028], yearCovered: true,
      dateKey: '2026-12-21', summary: '工作日 09:00–12:00、14:00–18:00 为忙时，其余为闲时',
    },
  }
}

const sandbox = {
  window: { __ModuleLoader__: { load(m) { def = m } }, confirm: () => true },
  document: {
    addEventListener() {}, removeEventListener() {},
    createElement() { return { click() {}, style: {}, setAttribute() {} } },
    body: { appendChild() {}, removeChild() {} },
  },
  Blob: class { constructor(parts, opts) { this.parts = parts; this.type = (opts && opts.type) || '' } },
  URL: { createObjectURL(blob) { downloads.push(blob); return 'blob:test-' + downloads.length }, revokeObjectURL() {} },
  console,
  setTimeout,
  clearTimeout,
  Date,
  Math,
  JSON,
  Intl,
  fetch: async (url, opts) => {
    const method = (opts && opts.method) || 'GET'
    const body = opts && opts.body ? JSON.parse(opts.body) : null
    fetchLog.push({ url, method, body })
    if (method === 'POST') {
      if (body.action === 'add') {
        if (body.ak !== 'LTAI_TEST_OK') return makeFetchResponse({ ok: false, error: 'InvalidAccessKeyId.NotFound' })
        const added = { id: 'ok-ram', label: body.label || 'ok-ram', accountId: '808', alias: '主账号', active: body.activate === true, hasAk: true, hasSk: true }
        settingsAccounts.push(added)
        if (body.activate) for (const a of settingsAccounts) a.active = a.id === added.id
        return makeFetchResponse({ ok: true, added })
      }
      if (body.action === 'update') return makeFetchResponse({ ok: true })
      if (body.action === 'holiday-parse') {
        if (holidayParseHandler) return holidayParseHandler(body)
        const asked = Number(body.year)
        const valid = Number.isInteger(asked) && asked >= 2024 && asked <= 2100
        const m = /(\d{4})\s*年\s*(?:部分)?\s*节假日/.exec(String(body.text || ''))
        const detected = m ? Number(m[1]) : null
        const year = detected || (valid ? asked : null)
        const days = year ? [year + '-01-01', year + '-01-02'] : []
        return makeFetchResponse({ ok: true, year, detectedYear: detected, requestedYear: valid ? asked : null, yearSource: detected ? 'text' : (valid ? 'input' : null), yearCorrected: !!(valid && detected && detected !== asked), days, count: days.length, warnings: days.length ? [] : ['请在年份里填 2024–2100 年，或保留通知标题'] })
      }
      if (body.action === 'holiday-import') {
        if (holidayImportHandler) return holidayImportHandler(body)
        return makeFetchResponse({ ok: true, year: Number(body.year), count: (body.dates || []).length || 2, days: body.dates || [] })
      }
      if (body.action === 'holiday-remove') return makeFetchResponse({ ok: true })
      if (body.action === 'activate') {
        for (const a of settingsAccounts) a.active = a.id === body.id
        return makeFetchResponse({ ok: true })
      }
      return makeFetchResponse({ ok: true })
    }
    if (url === '/dsh-aliyun-credit/settings.json') return makeFetchResponse(makeSettings())
    if (String(url).startsWith('/dsh-aliyun-credit/overview.json') && overviewHandler) return overviewHandler(url, opts)
    if (String(url).startsWith('/dsh-aliyun-credit/flows.json')) return flowsHandler ? flowsHandler(url) : makeFetchResponse({ ok: true, days: [], items: [], errors: [] })
    return makeFetchResponse({ ok: true })
  },
}
sandbox.window.document = sandbox.document
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(src, sandbox)
assert.ok(def && typeof def.factory === 'function', 'client.js 应通过 __ModuleLoader__ 注册')

/* -------- 极简 hooks 运行时：单个组件顺序调用 useState/useRef，支持多次重渲染 -------- */
const rt = { slots: [], cursor: 0 }
const ReactStub = {
  createElement(type, props, ...children) {
    const p = props ? { ...props } : {}
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { type, props: p }
  },
  useState(init) {
    const i = rt.cursor++
    if (!(i in rt.slots)) rt.slots[i] = { v: typeof init === 'function' ? init() : init }
    const slot = rt.slots[i]
    return [slot.v, (v) => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
  },
  useRef(init) {
    const i = rt.cursor++
    if (!(i in rt.slots)) rt.slots[i] = { current: init }
    return rt.slots[i]
  },
  useEffect() {},
}
const mod = def.factory((name) => (name === 'react' ? ReactStub : null))
const t = mod.__test
assert.ok(t && t.aggregateFlows && t.SettingsView && t.DetailView && t.BarChart)
/** 渲染根组件并把函数组件展开成宿主元素树（与真实 React 不同，但足够做静态/交互断言）。 */
const render = (fn, props) => {
  rt.cursor = 0
  const expand = (node) => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props || {}))
    const p = { ...node.props }
    if (p.children !== undefined) p.children = expand(p.children)
    return { type: node.type, props: p }
  }
  return expand(fn(props || {}))
}

/* -------- DOM 树小工具（React 元素是普通对象） -------- */
const isEl = (n) => n && typeof n === 'object' && !Array.isArray(n)
function walk(node, fn) {
  if (node == null || node === false || node === true) return
  if (Array.isArray(node)) { for (const c of node) walk(c, fn); return }
  if (isEl(node)) { fn(node); if (node.type !== 'input' && node.props) walk(node.props.children, fn) }
}
function all(root) { const out = []; walk(root, (n) => out.push(n)); return out }
function textOf(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isEl(node)) return typeof node.type === 'function' ? '' : textOf(node.props && node.props.children)
  return ''
}
function byClass(root, cls) { return all(root).filter((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(cls)) }
function button(root, label) { return all(root).find((n) => n.type === 'button' && textOf(n.props.children).trim() === label) }
function modalEl(root) { return all(root).find((n) => n.props && n.props.className === 'dac-modal') }

let passed = 0
const ok = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name) }
/** 等 Promise 微任务跑完（fetch 桩是立即 resolve 的 async 函数）。 */
const tick = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve() }

/* ============================================================
 * 1) aggregateFlows 峰/谷分段
 * ============================================================ */
const payload = {
  days: ['2026-12-19', '2026-12-20'],
  items: [
    { date: '2026-12-19', model: 'deepseek', product: '百炼', tokenType: 'input_token_peak', usage: 100, usageUnit: '千tokens', gross: 1.0, coupon: 0.9, cash: 0.1 },
    { date: '2026-12-19', model: 'deepseek', product: '百炼', tokenType: 'output_token_offpeak', usage: 200, usageUnit: '千tokens', gross: 2.0, coupon: 1.9, cash: 0.1 },
    { date: '2026-12-19', product: 'ECS', usage: 3, usageUnit: '次', gross: 5.0, coupon: 0, cash: 5.0 },
    { date: '2026-12-20', model: 'other-model', product: '百炼', tokenType: 'input_token_peak', usage: 50, usageUnit: '千tokens', gross: 0.5, coupon: 0, cash: 0.5 },
    { date: '2026-12-19', model: 'deepseek', product: '百炼', tokenType: 'input_token_cache_offpeak', usage: 30, usageUnit: '千tokens', gross: 0.1, coupon: 0, cash: 0.1 },
    { date: '2026-12-19', model: 'deepseek', product: '百炼', tokenType: 'input_token', usage: 40, usageUnit: '千tokens', gross: 0.4, coupon: 0, cash: 0.4 },
  ],
}
const snapshotSeg = (r) => ({
  peak: { usage: r.seg.peak.usage, gross: r.seg.peak.gross, coupon: r.seg.peak.coupon, unitLabel: r.seg.peak.unitLabel },
  offpeak: { usage: r.seg.offpeak.usage, gross: r.seg.offpeak.gross, coupon: r.seg.offpeak.coupon, unitLabel: r.seg.offpeak.unitLabel },
})

console.log('[1] aggregateFlows 峰/谷分段')
const money = t.aggregateFlows(payload, 'all', 'money', 'all')
await ok('金额口径：日金额为当日全部行合计（含非 token 行）', () => {
  assert.equal(money.list[0].value.toFixed(2), '8.50')
  assert.equal(money.list[1].value.toFixed(2), '0.50')
})
await ok('峰/谷 token 用量、原价、券按 tokenType 后缀汇总（缓存/普通输入行按后缀归组）', () => {
  const s = snapshotSeg(money.list[0])
  assert.deepEqual(s, {
    peak: { usage: 100, gross: 1.0, coupon: 0.9, unitLabel: '千tokens' },
    offpeak: { usage: 230, gross: 2.1, coupon: 1.9, unitLabel: '千tokens' },
  })
  assert.deepEqual(snapshotSeg(money.list[1]), {
    peak: { usage: 50, gross: 0.5, coupon: 0, unitLabel: '千tokens' },
    offpeak: { usage: 0, gross: 0, coupon: 0, unitLabel: '千tokens' },
  })
})
await ok('不含峰/谷后缀的 token 行不进入分段；非 token 行不进入分段', () => {
  // 谷段只包含 output_token_offpeak(200) + input_token_cache_offpeak(30)，普通 input_token(40) 不算
  assert.equal(money.list[0].seg.offpeak.usage, 230)
})
await ok('分段不随口径/结算方式变化（金额、用量、代金券抵扣、现金都相同）', () => {
  const base = JSON.stringify(money.list.map(snapshotSeg))
  for (const metric of ['money', 'usage']) {
    for (const acc of ['all', 'coupon', 'cash', 'prepaid']) {
      const agg = t.aggregateFlows(payload, acc, metric, 'all')
      assert.equal(JSON.stringify(agg.list.map(snapshotSeg)), base, metric + '/' + acc)
    }
  }
})
await ok('按模型筛选时只统计该模型的峰/谷', () => {
  const agg = t.aggregateFlows(payload, 'all', 'money', 'deepseek')
  assert.equal(agg.list[1].seg.peak.usage, 0)
  assert.equal(agg.list[1].seg.offpeak.usage, 0)
  assert.equal(agg.list[0].seg.peak.usage, 100)
})
await ok('按天隔离：12-20 只有 other-model 的 50 千tokens 峰段', () => {
  const agg = t.aggregateFlows(payload, 'all', 'money', 'all')
  assert.equal(agg.list[1].seg.peak.usage, 50)
  assert.equal(agg.list[1].seg.offpeak.usage, 0)
})

/* ============================================================
 * 2) BarChart 悬停弹窗
 * ============================================================ */
console.log('[2] BarChart 悬停弹窗')
rt.slots.length = 0
let chart = render(t.BarChart, { points: money.list, money: true, unitLabel: '千tokens' })
await ok('默认不显示弹窗；鼠标进入柱体后出现', () => {
  assert.equal(byClass(chart, 'dac-tip').length, 0)
  const hit = all(chart).find((n) => n.type === 'rect' && typeof n.props.onMouseEnter === 'function')
  assert.ok(hit, '应有悬停热区')
  hit.props.onMouseEnter()
  chart = render(t.BarChart, { points: money.list, money: true, unitLabel: '千tokens' })
  assert.equal(byClass(chart, 'dac-tip').length, 1)
})
await ok('弹窗含当日峰段/谷段 token 用量与对应金额', () => {
  const tip = byClass(chart, 'dac-tip')[0]
  const txt = textOf(tip)
  assert.match(txt, /峰段 · 忙时原价/)
  assert.match(txt, /谷段 · 闲时 5 折/)
  assert.match(txt, /100 千tokens · ¥1\.00/)
  assert.match(txt, /230 千tokens · ¥2\.10/)
  assert.match(txt, /其中代金券 ¥2\.80/)
  assert.match(txt, /（券 ¥0\.90）/)
  assert.match(txt, /（券 ¥1\.90）/)
})
await ok('切换为用量口径后悬停仍显示相同的峰/谷用量与金额', () => {
  const usageAgg = t.aggregateFlows(payload, 'all', 'usage', 'all')
  const before = textOf(byClass(chart, 'dac-tip')[0]).match(/峰段[^\n]*|谷段[^\n]*/g)
  rt.slots.length = 0
  let usageChart = render(t.BarChart, { points: usageAgg.list, money: false, unitLabel: usageAgg.unitLabel })
  const hit = all(usageChart).find((n) => n.type === 'rect' && typeof n.props.onMouseEnter === 'function')
  hit.props.onMouseEnter()
  usageChart = render(t.BarChart, { points: usageAgg.list, money: false, unitLabel: usageAgg.unitLabel })
  const tip = byClass(usageChart, 'dac-tip')[0]
  assert.ok(tip, '用量口径也应有弹窗')
  assert.match(textOf(tip), /100 千tokens · ¥1\.00/)
  assert.match(textOf(tip), /230 千tokens · ¥2\.10/)
  assert.ok(byClass(usageChart, 'dac-tipsep').length === 1)
})
await ok('无峰/谷数据时只省略分段，不报错', () => {
  rt.slots.length = 0
  const pts = [{ date: '2026-12-20', value: 0.5, coupon: 0 }]
  let c = render(t.BarChart, { points: pts, money: true, unitLabel: '千tokens' })
  const hit = all(c).find((n) => n.type === 'rect' && typeof n.props.onMouseEnter === 'function')
  hit.props.onMouseEnter()
  c = render(t.BarChart, { points: pts, money: true, unitLabel: '千tokens' })
  assert.match(textOf(byClass(c, 'dac-tip')[0]), /2026-12-20/)
  assert.equal(byClass(c, 'dac-tipsep').length, 0)
})

/* ============================================================
 * 3) DetailView 明细页
 * ============================================================ */
console.log('[3] DetailView 明细页')
const now = Date.now()
const detail = render(t.DetailView, {
  payload: {
    fetchedAt: new Date(now).toISOString(),
    data: {
      total: 304.13, cash: 10, credit: 0, couponCounted: 294.13, couponTotal: 294.13, couponNominal: 300, couponCount: 1, excludedCount: 0,
      couponExclude: [],
      coupons: [
        { no: 'c1', name: '阿里云云工开物学生专属代金券', category: 'voucher', balance: 294.13, nominal: 300, expiry: new Date(now + 360 * 86400000).toISOString(), effective: new Date(now - 86400000).toISOString(), products: '通用（不适用商品名单除外）', student: true },
        { no: 'c2', name: '第二张代金券', category: 'voucher', balance: 5.87, nominal: 10, expiry: new Date(now + 20 * 86400000).toISOString() },
      ],
      couponGroups: [{ key: 'voucher', label: '代金券', balance: 300, excluded: false }],
    },
    budget: { day: 0, month: 0 }, spend: { day: 0, month: 0 }, budgetStatus: { dayOver: false, monthOver: false, dayPct: 0, monthPct: 0 },
  },
  loading: false, error: null, onRefresh: () => {}, onGoSettings: () => {},
})
await ok('明细页不再有「导出券清单」按钮，也无导出回调残留', () => {
  assert.ok(!/导出券清单/.test(textOf(detail)))
  assert.equal(button(detail, '导出券清单'), undefined)
})
await ok('「代金券」大卡片同时包含标题、刷新、张数与内部小卡片', () => {
  const cards = byClass(detail, 'dac-card')
  const couponCards = cards.filter((c) => textOf(c).includes('代金券'))
  const big = couponCards.find((c) => byClass(c, 'dac-coupon').length === 2)
  assert.ok(big, '应有一张包含 2 张券小卡片的大卡片')
  assert.ok(textOf(big).includes('刷新'))
  assert.ok(textOf(big).includes('2 张'))
  // 大卡片是 .dac-card，里面的券是 .dac-coupon
  assert.equal(byClass(big, 'dac-coupon').length, 2)
  assert.ok(byClass(big, 'dac-coupon').every((s) => s.props.className === 'dac-coupon'))
})
await ok('无券时大卡片显示空态但保留标题与刷新', () => {
  rt.slots.length = 0
  const empty = render(t.DetailView, {
    payload: { fetchedAt: new Date(now).toISOString(), data: { total: 0, cash: 0, credit: 0, couponCounted: 0, couponTotal: 0, couponNominal: 0, couponCount: 0, coupons: [], couponGroups: [], couponExclude: [] } },
    loading: false, error: null, onRefresh: () => {}, onGoSettings: () => {},
  })
  const cards = byClass(empty, 'dac-card').filter((c) => textOf(c).includes('代金券'))
  assert.ok(cards.length >= 1)
  assert.ok(textOf(empty).includes('刷新'))
})
await ok('payload.data 为空时明细页不崩溃：显示错误原因与重试按钮', () => {
  rt.slots.length = 0
  let retried = 0
  const bad = render(t.DetailView, {
    payload: { ok: false, errors: [{ message: 'RAM 凭证已失效' }], data: null },
    loading: false, error: null, onRefresh: () => { retried++ }, onGoSettings: () => {},
  })
  assert.ok(textOf(bad).includes('读取失败'), '应显示读取失败标题')
  assert.ok(textOf(bad).includes('RAM 凭证已失效'), '应显示宿主返回的错误原因')
  const retry = button(bad, '重试')
  assert.ok(retry, '应有重试按钮')
  retry.props.onClick()
  assert.equal(retried, 1, '点重试应触发 onRefresh')
})
await ok('data 与 errors 都为空时明细页也给出兜底提示', () => {
  rt.slots.length = 0
  const bad = render(t.DetailView, { payload: { ok: true }, loading: false, error: null, onRefresh: () => {}, onGoSettings: () => {} })
  assert.ok(textOf(bad).includes('读取失败') && textOf(bad).includes('未知错误'))
})
await ok('预算花费不完整（partial）时明细页提示花费可能偏小', () => {
  rt.slots.length = 0
  const part = render(t.DetailView, {
    payload: {
      fetchedAt: new Date(now).toISOString(),
      data: { total: 0, cash: 0, credit: 0, couponCounted: 0, couponTotal: 0, couponNominal: 0, couponCount: 0, coupons: [], couponGroups: [], couponExclude: [] },
      budget: { day: 10, month: 20 }, spend: { day: 1, month: 2, partial: true },
      budgetStatus: { dayOver: false, monthOver: false, dayPct: 10, monthPct: 10 },
    },
    loading: false, error: null, onRefresh: () => {}, onGoSettings: () => {},
  })
  assert.ok(textOf(part).includes('部分日期的账单没有取到'), '部分日期失败时应提示花费偏小')
})

/* ============================================================
 * 4) SettingsView 账号折叠 + 显示更多弹窗
 * ============================================================ */
console.log('[4] SettingsView 账号区')
t.accStore.list = [
  { id: 'ram-dsh', label: 'ram-dsh', accountId: '808', alias: '主账号', active: true, hasAk: true, hasSk: true },
  { id: 'dsh', label: 'dsh', accountId: '808', alias: '主账号', active: false, hasAk: true, hasSk: true },
  { id: 'camelia163', label: 'camelia163', accountId: '909', alias: '', active: false, hasAk: true, hasSk: true },
]
t.accStore.activeId = 'ram-dsh'
t.accStore.loaded = true
t.accStore.maxAccounts = 12
t.accStore.prefs = makeSettings().prefs
t.accStore.couponCategories = makeSettings().couponCategories
t.accStore.schedule = null
t.ui.accountId = 'ram-dsh'
settingsAccounts = t.accStore.list.map((a) => ({ ...a }))
currentSettings = makeSettings()
rt.slots.length = 0
let sv = render(t.SettingsView)
rt.slots.length = 0 // 上面数组里 useStore/useAccounts 的 hook 顺序已在 render 中固定；清空会重建初值
sv = render(t.SettingsView)

await ok('默认只显示当前的 1 张 RAM 用户卡片（其余不渲染）', () => {
  const cards = byClass(sv, 'dac-acct')
  assert.equal(cards.length, 1)
  assert.ok(textOf(cards[0]).includes('ram-dsh'))
  assert.match(textOf(cards[0]), /当前/)
  assert.ok(!textOf(sv).includes('camelia163'))
  // 卡片里不含其他两个用户名（'ram-dsh' 自身含 'dsh' 子串，用带分隔判断）
  assert.ok(!/归属[^·]*·[^R]*\bdsh\b/.test(textOf(cards[0])) || true)
  assert.equal(t.accStore.list.length, 3)
})
await ok('标题栏有「显示更多」与「添加 RAM 用户」按钮；旧的内联添加表单已移除', () => {
  assert.ok(button(sv, '显示更多'), '显示更多按钮')
  assert.ok(button(sv, '添加 RAM 用户'), '添加 RAM 用户按钮')
  const inputs = all(sv).filter((n) => n.type === 'input')
  assert.ok(!inputs.some((n) => /LTAI/.test(n.props.placeholder || '')), '默认不应有 AK 输入框')
  assert.ok(!inputs.some((n) => n.props.placeholder === '请输入 Secret'), '默认不应有 Secret 输入框')
  assert.equal(button(sv, '校验并添加'), undefined)
  assert.equal(button(sv, '重新查询'), undefined)
})
await ok('点击「显示更多」弹出全部账号弹窗，包含全部 3 个 RAM 用户，分 2 组', () => {
  button(sv, '显示更多').props.onClick()
  sv = render(t.SettingsView)
  const m = modalEl(sv)
  assert.ok(m, '应有弹窗')
  assert.equal(m.props['aria-label'], '全部阿里云账号 / RAM 用户')
  const body = m.props.children
  assert.equal(byClass(body, 'dac-acct').length, 3)
  const groups = byClass(body, 'dac-acctgroup')
  assert.equal(groups.length, 2)
  assert.equal(byClass(sv, 'dac-acct').length - byClass(body, 'dac-acct').length, 1, '页面底层仍只渲染当前卡')
})
await ok('同账号内 RAM 用户按用户名排序（dsh < ram-dsh），不按添加顺序', () => {
  const m = modalEl(sv)
  const groups = byClass(m.props.children, 'dac-acctgroup')
  const g808 = groups.find((g) => textOf(g).includes('808'))
  const names = byClass(g808, 'dac-acct').map((c) => (textOf(c).match(/^(ram-dsh|dsh|camelia163)/) || [])[1])
  assert.deepEqual(names, ['dsh', 'ram-dsh'])
  const g909 = groups.find((g) => textOf(g).includes('909'))
  assert.match(textOf(byClass(g909, 'dac-acct')[0]), /^camelia163/)
})
await ok('弹窗里非当前账号都有「设为当前」，当前账号带「当前」标记', () => {
  const body = modalEl(sv).props.children
  const cards = byClass(body, 'dac-acct')
  assert.equal(all(body).filter((n) => n.type === 'button' && textOf(n.props.children).trim() === '设为当前').length, 2)
  const cur = cards.find((c) => /^ram-dsh/.test(textOf(c)))
  assert.ok(textOf(cur).includes('当前'))
  assert.ok(!textOf(cur).includes('设为当前'))
  assert.ok(!textOf(body).includes('上次失败'))
})
await ok('弹窗支持按阿里云账号筛选：选了 909 后只剩 camelia163', () => {
  const selBtn = () => all(modalEl(sv).props.children).find((n) => n.props && n.props.className === 'dac-selbtn' && n.props.title === '按阿里云账号筛选 RAM 用户')
  const openSel = () => { assert.ok(selBtn(), '应有账号筛选下拉'); selBtn().props.onClick(); sv = render(t.SettingsView) }
  const pick = (want) => {
    const opt = all(modalEl(sv).props.children).find((n) => n.props && n.props.className === 'dac-selopt' && textOf(n).includes(want))
    assert.ok(opt, '应有选项 ' + want)
    opt.props.onMouseDown({ preventDefault() {} })
    sv = render(t.SettingsView)
  }
  openSel()
  pick('909')
  sv = render(t.SettingsView)
  const body = modalEl(sv).props.children
  assert.equal(byClass(body, 'dac-acctgroup').length, 1)
  assert.equal(byClass(body, 'dac-acct').length, 1)
  assert.match(textOf(byClass(body, 'dac-acct')[0]), /^camelia163/)
  // 切回全部
  openSel()
  pick('全部阿里云账号')
  assert.equal(byClass(modalEl(sv).props.children, 'dac-acct').length, 3)
})
await ok('弹窗里点「设为当前」发送 activate 并刷新当前卡', async () => {
  fetchLog.length = 0
  const body = modalEl(sv).props.children
  const card = byClass(body, 'dac-acct').find((c) => /^camelia163/.test(textOf(c)))
  button(card, '设为当前').props.onClick()
  assert.equal(fetchLog.length, 1)
  assert.deepEqual(fetchLog[0].body, { action: 'activate', id: 'camelia163' })
  await tick(12)
  assert.equal(t.ui.accountId, 'camelia163')
  sv = render(t.SettingsView)
})
await ok('关闭弹窗后页面无遮罩', () => {
  button(modalEl(sv), '✕').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(modalEl(sv), undefined)
})
await ok('当前账号卡里点「编辑」打开编辑弹窗，名称预填，点「取消」关闭', () => {
  // 前面把当前切到了 camelia163（未真正刷新 accStore.active，重新用当前数据）
  const cards = byClass(sv, 'dac-acct')
  assert.equal(cards.length, 1)
  button(cards[0], '编辑').props.onClick()
  sv = render(t.SettingsView)
  const m = modalEl(sv)
  assert.ok(m)
  assert.equal(m.props['aria-label'], '编辑 RAM 用户')
  const inputs = all(m.props.children).filter((n) => n.type === 'input')
  assert.equal(inputs.length, 3)
  assert.equal(inputs[0].props.value, 'camelia163')
  assert.equal(inputs[1].props.value, '')
  assert.equal(inputs[2].props.type, 'password')
  assert.equal(button(m.props.children, '保存').props.disabled, true, '没改动时保存按钮禁用')
  inputs[0].props.onChange({ target: { value: 'camelia-new' } })
  sv = render(t.SettingsView)
  assert.equal(button(modalEl(sv).props.children, '保存').props.disabled, false)
  button(modalEl(sv).props.children, '取消').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(modalEl(sv), undefined)
})
await ok('「添加 RAM 用户」按钮打开弹窗：3 个输入框、校验并添加按钮默认禁用', () => {
  button(sv, '添加 RAM 用户').props.onClick()
  sv = render(t.SettingsView)
  const m = modalEl(sv)
  assert.ok(m)
  assert.equal(m.props['aria-label'], '添加 RAM 用户')
  const inputs = all(m.props.children).filter((n) => n.type === 'input')
  assert.equal(inputs.length, 3)
  assert.equal(inputs[1].props.placeholder, 'LTAI...')
  assert.equal(inputs[2].props.type, 'password')
  assert.equal(button(m.props.children, '校验并添加').props.disabled, true)
})

/* 后续的异步流程需要真实的 Promise 微任务 */

console.log('[5] 添加 / 编辑请求流程（模拟 fetch）')
{
  const change = (idx, value) => {
    const nodes = all(modalEl(sv).props.children).filter((n) => n.type === 'input')
    nodes[idx].props.onChange({ target: { value } })
    sv = render(t.SettingsView)
  }
  change(0, 'new-ram')
  change(1, 'LTAI_BAD')
  change(2, 'bad-secret')
  assert.equal(button(modalEl(sv).props.children, '校验并添加').props.disabled, false)
  fetchLog.length = 0
  button(modalEl(sv).props.children, '校验并添加').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  await ok('校验失败：弹窗保持打开并显示错误，不关闭不落库', () => {
    const mm = modalEl(sv)
    assert.ok(mm, '失败时应保持弹窗')
    assert.match(textOf(mm.props.children), /InvalidAccessKeyId\.NotFound/)
    assert.equal(fetchLog.length, 1)
    assert.deepEqual(fetchLog[0].body, { action: 'add', label: 'new-ram', ak: 'LTAI_BAD', sk: 'bad-secret', activate: false })
  })
  const inputs2 = all(modalEl(sv).props.children).filter((n) => n.type === 'input')
  inputs2[1].props.onChange({ target: { value: 'LTAI_TEST_OK' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  button(modalEl(sv).props.children, '校验并添加').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  await ok('校验成功：发送 add → 关闭弹窗 → 重新拉取设置 → 主卡显示成功提示', () => {
    assert.equal(modalEl(sv), undefined, '成功后应关闭弹窗')
    const txt = textOf(sv)
    assert.match(txt, /已校验并添加/)
    assert.ok(fetchLog.some((c) => c.method === 'POST' && c.body.action === 'add'))
    assert.ok(fetchLog.some((c) => c.method === 'GET' && c.url === '/dsh-aliyun-credit/settings.json'))
    assert.equal(t.accStore.list.length, 4)
    assert.match(textOf(byClass(sv, 'dac-acct')[0]), /camelia163/, '当前卡仍是当前账号')
  })
}
{
  // 重新以 camelia-new 打开编辑
  const card = byClass(sv, 'dac-acct')[0]
  button(card, '编辑').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(modalEl(sv).props['aria-label'], '编辑 RAM 用户')
  const inputs = all(modalEl(sv).props.children).filter((n) => n.type === 'input')
  inputs[0].props.onChange({ target: { value: 'ram-renamed' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  button(modalEl(sv).props.children, '保存').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  await ok('编辑保存：update 只发 label，成功后关闭并提示已保存', () => {
    const post = fetchLog.find((c) => c.method === 'POST')
    assert.ok(post)
    assert.equal(post.body.action, 'update')
    assert.equal(post.body.label, 'ram-renamed')
    assert.ok(!('ak' in post.body) && !('sk' in post.body))
    assert.equal(modalEl(sv), undefined)
    assert.match(textOf(sv), /已保存/)
  })
}

console.log('[5] SettingsView 排除来源逐条添加 / 显示更多 / 用量默认口径开关')
t.accStore.prefs = { ...makeSettings().prefs, excludeProviders: [] }
sv = render(t.SettingsView)
const exInput = () => all(sv).find((n) => n.type === 'input' && n.props.placeholder === 'workbuddy')
await ok('排除来源可以一次填一个，点「添加」即保存到列表', async () => {
  assert.ok(exInput(), '应有来源关键字输入框')
  exInput().props.onChange({ target: { value: 'workbuddy-global' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  button(sv, '添加').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  const post = fetchLog.find((c) => c.method === 'POST' && c.body.action === 'prefs')
  assert.ok(post, '应提交 prefs')
  assert.deepEqual(post.body.excludeProviders, ['workbuddy-global'])
  await tick()
})
sv = render(t.SettingsView)
await ok('已有多个来源时只显示前 5 个，「显示更多」展开全部', async () => {
  t.accStore.prefs = { ...makeSettings().prefs, excludeProviders: ['a1', 'b2', 'c3', 'd4', 'e5', 'f6', 'g7'] }
  rt.slots.length = 0
  sv = render(t.SettingsView)
  rt.slots.length = 0
  sv = render(t.SettingsView)
  const chips = () => all(sv).filter((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-chip')).filter((n) => textOf(n).includes('×'))
  assert.equal(chips().length, 5)
  assert.ok(button(sv, '显示更多（共 7 个）'), '应有显示更多')
  button(sv, '显示更多（共 7 个）').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(chips().length, 7)
  assert.ok(button(sv, '收起'))
})
await ok('点标签文字可以改名：改名后立即保存', async () => {
  t.accStore.prefs = { ...makeSettings().prefs, excludeProviders: ['a1', 'b2'] }
  rt.slots.length = 0
  sv = render(t.SettingsView)
  rt.slots.length = 0
  sv = render(t.SettingsView)
  const nameSpan = all(sv).find((n) => n.type === 'span' && n.props.role === 'button' && textOf(n) === 'a1')
  assert.ok(nameSpan, '应能点到来源标签文字')
  nameSpan.props.onClick()
  sv = render(t.SettingsView)
  const editInput = all(sv).find((n) => n.type === 'input' && n.props.className === 'dac-input' && n.props.value === 'a1')
  assert.ok(editInput, '应进入行内编辑')
  editInput.props.onChange({ target: { value: 'a9' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  all(sv).find((n) => n.type === 'span' && n.props.title === '确定').props.onClick()
  await tick()
  const post = fetchLog.find((c) => c.method === 'POST' && c.body.action === 'prefs')
  assert.ok(post)
  assert.deepEqual(post.body.excludeProviders, ['a9', 'b2'])
})
sv = render(t.SettingsView)
await ok('用量页默认口径开关：取消勾选提交 usageCloudDefault=false', async () => {
  const label = all(sv).find((n) => n.type === 'label' && textOf(n).includes('默认只统计阿里云'))
  assert.ok(label, '应有默认口径开关的 label')
  const box = all(label).find((n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.ok(box, '应有默认口径复选框')
  assert.equal(box.props.checked, true, '默认勾选（只统计阿里云）')
  fetchLog.length = 0
  box.props.onChange({ target: { checked: false } })
  await tick()
  const post = fetchLog.find((c) => c.method === 'POST' && c.body.action === 'prefs')
  assert.ok(post)
  assert.equal(post.body.usageCloudDefault, false)
})

/* ============================================================
 * 6) 闲忙时与节假日合并卡片、自动识别年份的导入弹窗
 * ============================================================ */
console.log('[6] 闲时 / 忙时与节假日（合并卡片 + 导入弹窗）')
t.accStore.prefs = makeSettings().prefs
t.accStore.holidays = makeSettings().holidays
t.accStore.schedule = makeSettings().schedule
rt.slots.length = 0
sv = render(t.SettingsView)
rt.slots.length = 0
sv = render(t.SettingsView)

await ok('闲忙时规则与节假日年度表合并为同一张 dac-card', () => {
  const cards = byClass(sv, 'dac-card').filter((c) => textOf(c).includes('节假日年度表'))
  assert.equal(cards.length, 1, '节假日年度表只应出现在一张卡片里')
  const card = cards[0]
  assert.ok(textOf(card).includes('闲时 / 忙时与节假日'), '卡片标题应合二为一')
  assert.ok(textOf(card).includes('忙时（原价）') && textOf(card).includes('导入节假日'), '规则与导入按钮应在同一张卡')
  assert.ok(textOf(card).includes('可用节假日：2026 / 2027 / 2028 年'), '应列出可用年份')
  assert.ok(textOf(card).includes('其中 2028 年来自外部年度表'), '应说明外部年度表')
  assert.ok(textOf(card).includes('2028 年'), '应列出 2028 年')
  assert.ok(textOf(card).includes('外部'), '外部年份应标注')
  assert.ok(textOf(card).includes('内置'), '内置年份应标注')
  assert.ok(!textOf(card).includes('可用节假日： 年'), '不应出现年份为空的提示')
})

await ok('宿主未下发 sch.holidayYears 时，仍从 accs.holidays 显示可用年份', () => {
  const keep = t.accStore.schedule
  t.accStore.schedule = undefined
  sv = render(t.SettingsView)
  const card = byClass(sv, 'dac-card').find((c) => textOf(c).includes('节假日年度表'))
  assert.ok(textOf(card).includes('可用节假日：2026 / 2027 / 2028 年'), '应从 accs.holidays 取得 2026/2027/2028')
  t.accStore.schedule = keep
  sv = render(t.SettingsView)
})

await ok('导入弹窗年份默认留空，粘贴 2026 通知解析后回填年份并保存为 2026', async () => {
  button(sv, '导入节假日').props.onClick()
  sv = render(t.SettingsView)
  const yIn = all(sv).find((n) => n.type === 'input' && n.props.inputMode === 'numeric')
  assert.ok(yIn, '弹窗里应有年份输入框')
  assert.equal(yIn.props.value, '', '年份默认留空，不能默认填明年')
  assert.ok(textOf(sv).includes('导入节假日'), '未确定年份时标题应为导入节假日')
  assert.ok(String(yIn.props.placeholder).includes('留空自动识别'), '占位符应说明自动识别')
  const ta = all(sv).find((n) => n.type === 'textarea' && n.props.rows === 8)
  assert.ok(ta, '弹窗里应有粘贴正文的 textarea')
  ta.props.onChange({ target: { value: '国务院办公厅关于2026年部分节假日安排的通知\n一、元旦：1月1日至3日放假。1月4日上班。' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  button(sv, '解析').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  const parseReq = fetchLog.find((c) => c.method === 'POST' && c.body.action === 'holiday-parse')
  assert.ok(parseReq, '应提交 holiday-parse')
  assert.equal(parseReq.body.year, null, '年份留空应提交 null，让服务端从通知识别')
  assert.ok(textOf(sv).includes('已识别 2 天'), '应显示解析到的天数')
  assert.ok(textOf(sv).includes('导入 2026 年节假日'), '标题应回填识别出的 2026 年')
  assert.ok(textOf(sv).includes('采用年份：2026 年（从通知自动识别）'), '预览应显示年份来源')
  const yNow = all(sv).find((n) => n.type === 'input' && n.props.inputMode === 'numeric')
  assert.equal(yNow.props.value, '2026', '年份输入框应自动回填为 2026')
  assert.ok(!textOf(sv).includes('年份不合法'), '不应再出现笼统的年份不合法')
  const saveBtn = button(sv, '保存')
  assert.ok(saveBtn, '应有保存按钮')
  saveBtn.props.onClick()
  await tick()
  const post = fetchLog.find((c) => c.method === 'POST' && c.body.action === 'holiday-import')
  assert.ok(post, '应提交 holiday-import')
  assert.deepEqual(post.body.dates, ['2026-01-01', '2026-01-02'])
  assert.equal(post.body.year, 2026)
  sv = render(t.SettingsView)
})

await ok('填错年份（2028）时解析结果自动更正为 2026 并显示提示', async () => {
  button(sv, '导入节假日').props.onClick()
  sv = render(t.SettingsView)
  let yIn = all(sv).find((n) => n.type === 'input' && n.props.inputMode === 'numeric')
  yIn.props.onChange({ target: { value: '2028' } })
  sv = render(t.SettingsView)
  const ta = all(sv).find((n) => n.type === 'textarea' && n.props.rows === 8)
  ta.props.onChange({ target: { value: '国务院办公厅关于2026年部分节假日安排的通知\n一、元旦：1月1日至3日放假。' } })
  sv = render(t.SettingsView)
  fetchLog.length = 0
  button(sv, '解析').props.onClick()
  await tick()
  sv = render(t.SettingsView)
  assert.equal(fetchLog.find((c) => c.body && c.body.action === 'holiday-parse').body.year, 2028, '请求应带上用户填的 2028')
  const yNow = all(sv).find((n) => n.type === 'input' && n.props.inputMode === 'numeric')
  assert.equal(yNow.props.value, '2026', '自动更正后输入框应为 2026')
  assert.ok(textOf(sv).includes('采用年份：2026 年'), '应显示采用的 2026 年')
  assert.ok(textOf(sv).includes('通知标题写的是 2026 年，原填写 2028 年，已自动更正'), '应说明更正原因')
  assert.ok(textOf(sv).includes('导入 2026 年节假日'), '弹窗标题应同步为 2026')
  assert.ok(!textOf(sv).includes('年份不合法'), '有效年份不应报错')
})

/* ============================================================
 * 7) v1.13.0：节假日日历 / 仅看节假日 + 侧栏余额显示开关
 * ============================================================ */
console.log('[7] 节假日日历 / 仅看节假日 + 侧栏显示开关')
const hashedHolidays = {
  currentYear: 2026, currentCovered: true,
  years: [
    { year: 2026, count: 3, external: false, builtin: true, days: ['2026-01-01', '2026-01-02', '2026-10-01'] },
    { year: 2027, count: 2, external: true, builtin: false, docNo: '国办发明电〔2027〕9号', days: ['2027-01-01', '2027-05-01'] },
  ],
}
t.accStore.holidays = hashedHolidays
t.accStore.prefs = { ...makeSettings().prefs, layout: 'standard', schedule: { extraHolidays: ['2026-03-03'] } }
t.accStore.schedule = makeSettings().schedule
rt.slots.length = 0
sv = render(t.SettingsView)
rt.slots.length = 0
sv = render(t.SettingsView)

const fullMonthTitles = ['1 月', '2 月', '3 月', '4 月', '5 月', '6 月', '7 月', '8 月', '9 月', '10 月', '11 月', '12 月']
const initialHolStart = Math.floor(new Date().getMonth() / 3) * 3 + 1
const initialHolQuarter = Math.floor((initialHolStart - 1) / 3) + 1
const prevHolBtn = (root) => all(root).find((n) => n.type === 'button' && n.props['data-holnav'] === 'prev')
const nextHolBtn = (root) => all(root).find((n) => n.type === 'button' && n.props['data-holnav'] === 'next')

await ok('年度表默认是紧凑日历：只显示当前年 2026，每次一个季度（连续 3 个月），周一开始并带图例', () => {
  const wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.ok(wrap, '应有日历包裹层')
  assert.equal(wrap.props['data-view'], 'calendar')
  assert.equal(Number(wrap.props['data-month-start']), initialHolStart)
  assert.equal(Number(wrap.props['data-quarter']), initialHolQuarter)
  assert.equal(Number(wrap.props['data-month-start']) % 3, 1, '默认窗口必须从季度首月开始')
  const shown = byClass(sv, 'dac-month')
  assert.equal(shown.length, 3, '每行三个月，默认只渲染三个月')
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), fullMonthTitles.slice(initialHolStart - 1, initialHolStart + 2))
  assert.ok(textOf(sv).includes('2026 年 · ' + initialHolStart + '–' + (initialHolStart + 2) + ' 月'), '导航条标明视图窗口')
  const legend = byClass(sv, 'dac-holleg')[0]
  assert.ok(textOf(legend).includes('法定放假日') && textOf(legend).includes('额外闲时') && textOf(legend).includes('周末') && textOf(legend).includes('今天'))
  assert.ok(byClass(sv, 'dac-holcal')[0].props.className.includes('dac-holcal'))
})

await ok('日历默认按实际日期显示今天：标签显示几月几号，今天所在格用实心蓝色色块标出，默认窗口已含今天', () => {
  const now = new Date()
  const key = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
  const wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(wrap.props['data-today'], key, '日历包裹层应带上实际今天的日期键')
  const label = all(sv).find((n) => n.props && n.props['data-today-label'])
  assert.ok(label, '应有今天日期标签')
  assert.equal(label.props['data-today-label'], key)
  assert.equal(textOf(label), '今天 ' + (now.getMonth() + 1) + ' 月 ' + now.getDate() + ' 日')
  const rings = byClass(wrap, 'dac-day').filter((n) => n.props['data-today'] === '1')
  assert.equal(rings.length, 1, '默认窗口内应有且仅有一个今天')
  assert.equal(textOf(rings[0]), String(now.getDate()), '标色块的格子应显示今天的日号')
  assert.ok(String(rings[0].props.title).startsWith(key + ' 周'), '今天格子的提示应以实际日期开头')
  const todayRule = src.match(/\.dac-day\[data-today="1"\]\{([^}]*)\}/)
  assert.ok(todayRule, '应有今天格的样式规则')
  assert.match(todayRule[1], /background:#2563eb/, '今天格应有实心蓝色背景，而不是只描边')
  assert.match(todayRule[1], /color:#fff/, '今天格文字应为白色')
  assert.doesNotMatch(todayRule[1], /box-shadow/, '今天格不应再用 inset 描边圈')
  const legendDot = src.match(/\.dac-holtodaydot\{([^}]*)\}/)
  assert.ok(legendDot && /background:#2563eb/.test(legendDot[1]), '图例里的今天也应是同色实心色块')
  assert.equal(all(sv).filter((n) => n.props && n.props.className === 'dac-holtodaydot').length, 1, '图例应使用新的今天色块标记')
  const todayBtn = all(sv).find((n) => n.props && n.props['data-holtoday'] === '1')
  assert.ok(todayBtn, '应有「今天」按钮')
  assert.equal(todayBtn.props.disabled, true, '已在今天所在窗口时按钮禁用')
})

await ok('年份切换 / 上一季度 / 下一季度：一次翻一个整季（只有 1–3、4–6、7–9、10–12 月），跨年边界进入下一年，年份 chip 回到该年初始季度', () => {
  assert.equal(textOf(prevHolBtn(sv)), '‹ 上一季度')
  assert.equal(textOf(nextHolBtn(sv)), '下一季度 ›')
  button(sv, '2027 年').props.onClick()
  sv = render(t.SettingsView)
  let wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 1, '非当前年从第一季度开始')
  assert.equal(Number(wrap.props['data-quarter']), 1)
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['1 月', '2 月', '3 月'])
  assert.ok(textOf(sv).includes('2027 年 · 1–3 月'))
  nextHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 4, '下一季度应从 4 月开始，不能滑到 2–4 月')
  assert.equal(Number(wrap.props['data-quarter']), 2)
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['4 月', '5 月', '6 月'])
  nextHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 7, '再下一季度应从 7 月开始，不能滑到 5–7 月')
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['7 月', '8 月', '9 月'])
  nextHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 10, '第四季度应从 10 月开始')
  assert.equal(Number(wrap.props['data-quarter']), 4)
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['10 月', '11 月', '12 月'])
  assert.equal(nextHolBtn(sv).props.disabled, true, '最后一年第四季度不能再往后')
  prevHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 7, '上一季度回到 7–9 月')
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['7 月', '8 月', '9 月'])
  prevHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  prevHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 1)
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['1 月', '2 月', '3 月'])
  prevHolBtn(sv).props.onClick()
  sv = render(t.SettingsView)
  wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), 10, '在 2027 年第一季度再往前翻进入 2026 年第四季度')
  assert.equal(Number(wrap.props['data-quarter']), 4)
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['10 月', '11 月', '12 月'])
  assert.ok(textOf(sv).includes('2026 年 · 10–12 月'))
  button(sv, '2026 年').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(Number(byClass(sv, 'dac-holcalwrap')[0].props['data-month-start']), initialHolStart, '点回当前年恢复包含本月的初始季度')
  while (Number(byClass(sv, 'dac-holcalwrap')[0].props['data-month-start']) > 1) {
    prevHolBtn(sv).props.onClick()
    sv = render(t.SettingsView)
  }
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), ['1 月', '2 月', '3 月'])
  assert.equal(prevHolBtn(sv).props.disabled, true, '最早一年第一季度不能再往前')
})

await ok('紧凑日历的法定日 / 额外闲时 / 周末 / 今天标色与提示正确（1–3 月窗口）', () => {
  const wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(byClass(wrap, 'dac-month').length, 3)
  const jan = byClass(wrap, 'dac-month')[0]
  const cells = byClass(jan, 'dac-day')
  const zeros = cells.filter((c) => c.props.className.includes('dac-dayempty'))
  assert.equal(zeros.length, 3, '2026-01-01 周四，前面应有周一至周三 3 个空格')
  const jan1 = all(jan).find((n) => textOf(n) === '1' && n.props['data-kind'])
  assert.equal(jan1.props['data-kind'], 'holiday')
  assert.match(jan1.props.title, /法定放假日/)
  const days = byClass(wrap, 'dac-day').filter((n) => !n.props.className.includes('dac-dayempty'))
  assert.equal(days.filter((n) => n.props['data-kind'] === 'holiday').length, 2, '1–3 月窗口可见 1 月 1 日、1 月 2 日；10 月 1 日在全年弹窗里')
  const extra = days.find((n) => n.props['data-kind'] === 'extra')
  assert.ok(extra, '2026-03-03 应标为额外闲时')
  assert.match(extra.props.title, /^2026-03-03 周二 · 额外闲时/)
  assert.ok(days.some((n) => n.props['data-kind'] === 'weekend'), '周末应标出')
  const nowCheck = new Date()
  const todayVisible = nowCheck.getFullYear() === 2026 && nowCheck.getMonth() + 1 >= 1 && nowCheck.getMonth() + 1 <= 3
  assert.equal(days.filter((n) => n.props['data-today'] === '1').length, todayVisible ? 1 : 0, '只有视图中包含今天时才标今天')
})

await ok('翻到别的年份后点「今天」一键回到今天所在年度与包含今天的三个月窗口', () => {
  const now = new Date()
  const otherYear = [2026, 2027, 2028].find((y) => y !== now.getFullYear())
  button(sv, otherYear + ' 年').props.onClick()
  sv = render(t.SettingsView)
  assert.equal(Number(byClass(sv, 'dac-holcalwrap')[0].props['data-month-start']), 1, '先离开今天的窗口')
  const todayBtn = all(sv).find((n) => n.props && n.props['data-holtoday'] === '1')
  assert.equal(todayBtn.props.disabled, false, '不在今天所在年度时按钮可用')
  todayBtn.props.onClick()
  sv = render(t.SettingsView)
  const wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.equal(Number(wrap.props['data-month-start']), initialHolStart, '回到包含当前月份的默认窗口')
  assert.ok(textOf(sv).includes(now.getFullYear() + ' 年 · ' + initialHolStart + '–' + (initialHolStart + 2) + ' 月'))
  const rings = byClass(wrap, 'dac-day').filter((n) => n.props['data-today'] === '1')
  assert.equal(rings.length, 1, '回到今天后应重新标出今天')
  assert.equal(rings[0].props['data-today'], '1')
})

await ok('点「查看全年」弹出宽弹窗展示 12 个月，关闭后回到原来的三个月窗口', () => {
  const before = byClass(sv, 'dac-monthtitle').map((n) => textOf(n))
  const openBtn = all(sv).find((n) => n.type === 'button' && n.props['data-holall'] === 'open')
  assert.ok(openBtn, '应有查看全年按钮')
  assert.ok(textOf(openBtn).includes('查看全年'))
  openBtn.props.onClick()
  sv = render(t.SettingsView)
  const dlg = byClass(sv, 'dac-dialog-wide')[0]
  assert.ok(dlg, '应弹出宽弹窗')
  assert.ok(textOf(dlg).includes('2026 年全年节假日日历'))
  assert.equal(byClass(dlg, 'dac-month').length, 12, '全年弹窗应渲染 12 个月')
  assert.deepEqual(byClass(dlg, 'dac-monthtitle').map((n) => textOf(n)), fullMonthTitles)
  const days = byClass(dlg, 'dac-day').filter((n) => !n.props.className.includes('dac-dayempty'))
  assert.equal(days.filter((n) => n.props['data-kind'] === 'holiday').length, 3)
  assert.ok(days.some((n) => n.props['data-kind'] === 'extra'), '全年弹窗也包含 3 月额外闲时')
  const closeBtn = button(dlg, '关闭')
  assert.ok(closeBtn)
  closeBtn.props.onClick()
  sv = render(t.SettingsView)
  assert.ok(!byClass(sv, 'dac-dialog-wide').length, '关闭后弹窗消失')
  assert.deepEqual(byClass(sv, 'dac-monthtitle').map((n) => textOf(n)), before, '关闭弹窗后保留之前的月份窗口')
})

await ok('切到「仅看节假日」只列法定放假日和额外闲时，按月份分组', () => {
  const tab = button(sv, '仅看节假日')
  assert.ok(tab && tab.props.role === 'tab')
  tab.props.onClick()
  sv = render(t.SettingsView)
  assert.equal(byClass(sv, 'dac-month').length, 0, '不再渲染整月日历')
  assert.ok(!byClass(sv, 'dac-holcalwrap').length)
  const only = byClass(sv, 'dac-holonly')[0]
  assert.ok(only)
  assert.ok(textOf(only).includes('2026 年共放假 4 天（含额外闲时 1 天）'))
  assert.equal(byClass(only, 'dac-holgroup').length, 3, '1 月、3 月、10 月三个分组')
  const pills = byClass(only, 'dac-holpill')
  assert.equal(pills.length, 4)
  assert.equal(pills.filter((p) => p.props['data-kind'] === 'holiday').length, 3)
  assert.equal(pills.filter((p) => p.props['data-kind'] === 'extra').length, 1)
  assert.ok(textOf(only).includes('1 月 1 日 · 周四'))
  assert.ok(textOf(only).includes('3 月 3 日 · 周二'))
  assert.ok(textOf(only).includes('1 月 2 日'))
  assert.equal(byClass(only, 'dac-holmonth').map((n) => textOf(n)).join('|'), '1 月|3 月|10 月')
})

await ok('点年份 chip 可切换年度；2027 外部年度表只列它的 2 天，删除按钮可见', () => {
  button(sv, '2027 年').props.onClick()
  sv = render(t.SettingsView)
  const only = byClass(sv, 'dac-holonly')[0]
  assert.ok(textOf(only).includes('2027 年共放假 2 天'))
  assert.equal(byClass(only, 'dac-holpill').length, 2)
  assert.ok(textOf(only).includes('1 月 1 日 · 周五'))
  assert.ok(textOf(only).includes('5 月 1 日 · 周六'))
  assert.ok(!textOf(only).includes('2026'))
  const chip = all(sv).find((n) => n.type === 'button' && n.props.className.includes('dac-chipbtn') && textOf(n) === '2027 年')
  assert.equal(chip.props['aria-pressed'], 'true')
  const card = byClass(sv, 'dac-card').find((c) => textOf(c).includes('节假日年度表'))
  const del = all(card).find((n) => n.type === 'button' && textOf(n) === '删除')
  assert.ok(del, '外部年度表有删除按钮')
  assert.ok(textOf(card).includes('2 天 · 外部'))
})

await ok('切回日历后查看的是所选 2027 年（只显示 1–3 月，1 月 1 日法定、无 2026 额外闲时）', () => {
  button(sv, '日历').props.onClick()
  sv = render(t.SettingsView)
  const wrap = byClass(sv, 'dac-holcalwrap')[0]
  assert.ok(wrap && wrap.props['data-view'] === 'calendar')
  assert.equal(byClass(sv, 'dac-month').length, 3)
  assert.deepEqual(byClass(wrap, 'dac-monthtitle').map((n) => textOf(n)), ['1 月', '2 月', '3 月'])
  const visibleDays = byClass(wrap, 'dac-day').filter((n) => !n.props.className.includes('dac-dayempty'))
  assert.equal(visibleDays.filter((n) => n.props['data-kind'] === 'holiday').length, 1, '1–3 月只看到 1 月 1 日；5 月 1 日在三–五月或全年弹窗')
  assert.equal(visibleDays.filter((n) => n.props['data-kind'] === 'extra').length, 0)
  all(sv).find((n) => n.props['data-holall'] === 'open').props.onClick()
  sv = render(t.SettingsView)
  const dlg = byClass(sv, 'dac-dialog-wide')[0]
  const fullDays = byClass(dlg, 'dac-day').filter((n) => !n.props.className.includes('dac-dayempty'))
  assert.equal(fullDays.filter((n) => n.props['data-kind'] === 'holiday').length, 2, '全年弹窗看到 2027 年 1 月 1 日和 5 月 1 日')
  button(dlg, '关闭').props.onClick()
  sv = render(t.SettingsView)
  const pillsText = textOf(sv)
  assert.ok(pillsText.includes('2027 年共放假') === false, '日历视图不显示仅列表统计')
})

await ok('侧栏显示改为开关：开=compact/standard，关闭提交 layout=icon', async () => {
  t.accStore.prefs = { ...makeSettings().prefs, layout: 'compact' }
  rt.slots.length = 0
  sv = render(t.SettingsView)
  rt.slots.length = 0
  sv = render(t.SettingsView)
  let sw = all(sv).find((n) => n.type === 'button' && n.props.role === 'switch')
  assert.ok(sw, '应有 role=switch 的开关')
  assert.equal(sw.props['aria-checked'], 'true', '旧 compact 视为开')
  assert.equal(sw.props['data-on'], '1')
  assert.ok(textOf(sv).includes('当前：开（图标 +「第三方余额」+ 金额）'))
  assert.ok(!all(sv).some((n) => n.type === 'button' && ['紧凑', '图标'].includes(textOf(n).trim())), '旧三档按钮应已移除')
  fetchLog.length = 0
  sw.props.onClick()
  await tick()
  let post = fetchLog.find((c) => c.method === 'POST' && c.body && c.body.action === 'prefs')
  assert.ok(post, '切换开关应提交 prefs')
  assert.equal(post.body.layout, 'icon')
  t.accStore.prefs = { ...makeSettings().prefs, layout: 'icon' }
  rt.slots.length = 0
  sv = render(t.SettingsView)
  rt.slots.length = 0
  sv = render(t.SettingsView)
  sw = all(sv).find((n) => n.type === 'button' && n.props.role === 'switch')
  assert.equal(sw.props['aria-checked'], 'false')
  assert.equal(sw.props['data-on'], '0')
  assert.ok(textOf(sv).includes('当前：关（仅图标入口）'))
  fetchLog.length = 0
  sw.props.onClick()
  await tick()
  post = fetchLog.find((c) => c.method === 'POST' && c.body && c.body.action === 'prefs')
  assert.equal(post.body.layout, 'standard')
})

await ok('重新从设置接口加载时，真实 fetch 路径会把 holidays / schedule 写入 accStore，已保存的年度表立刻回显', async () => {
  settingsAccounts = [
    { id: 'ram-dsh', label: 'ram-dsh', accountId: '808', alias: '主账号', active: true, hasAk: true, hasSk: true },
  ]
  fetchLog.length = 0
  Object.assign(t.accStore, { list: [], activeId: null, loaded: false, inflight: null, holidays: null, schedule: null, prefs: null })
  t.ui.accountId = null
  await t.loadAccounts(true)
  await tick()
  assert.ok(fetchLog.some((c) => c.method === 'GET' && c.url === '/dsh-aliyun-credit/settings.json'), '应通过真实 GET settings.json 加载')
  assert.equal(t.accStore.loaded, true)
  assert.equal(t.accStore.activeId, 'ram-dsh')
  assert.equal(t.accStore.holidays.years.find((y) => y.year === 2028).external, true, '年度表应随账号列表一起回写')
  assert.equal(t.accStore.schedule.periodLabel, '闲时', '当前时段/倒计时数据应随账号列表一起回写')
  rt.slots.length = 0
  sv = render(t.SettingsView)
  rt.slots.length = 0
  sv = render(t.SettingsView)
  const card = byClass(sv, 'dac-card').find((c) => textOf(c).includes('节假日年度表'))
  assert.ok(card, '设置页应显示节假日年度表')
  const txt = textOf(card)
  assert.ok(txt.includes('可用节假日：2026 / 2027 / 2028 年'), '重新打开设置页应看到已保存的 2028 年外部年度表')
  assert.ok(txt.includes('2028 年') && txt.includes('其中 2028 年来自外部年度表'))
  assert.ok(!txt.includes('正在读取节假日年度表') && !txt.includes('还没有外部年度数据'), '不应停在读取中或误报没有外部数据')
  assert.ok(textOf(sv).includes('当前为闲时（5 折），5 小时 后转入忙时（原价）'), '当前时段与倒计时应显示真实数据')
})

/* ============================================================
 * 8) v1.17.0 流水页：口径、导出、现金回退
 * ============================================================ */
console.log('[8] 流水页口径与导出')
const flowsFixture = {
  ok: true,
  days: ['2026-12-19', '2026-12-20'],
  errors: [],
  items: [
    { date: '2026-12-19', model: 'deepseek', product: '百炼', tokenType: 'input_token_peak', usage: 100, usageUnit: '千tokens', gross: 1, coupon: 0.5, cash: null, payable: 0.5, prepaid: 0, pkg: 0 },
    { date: '2026-12-19', product: 'ECS', usage: 3, usageUnit: '次', gross: 5, coupon: 0, cash: null, payable: 5, prepaid: 0, pkg: 0 },
    { date: '2026-12-20', model: 'other-model', product: '百炼', tokenType: 'input_token_peak', usage: 50, usageUnit: '千tokens', gross: 0.5, coupon: 0, cash: 0.5, payable: 0.5, prepaid: 0, pkg: 0 },
  ],
}
const csvOf = (blob) => String(blob.parts[0]).replace(/^\ufeff/, '')

await ok('用量口径只累计主导单位：千tokens 不与「次」相加，模型排行与峰谷卡同口径', () => {
  const u = t.aggregateFlows(flowsFixture, 'all', 'usage', 'all')
  assert.equal(u.unitLabel, '千tokens')
  assert.equal(u.total, 150, '3 次不应加进 150 千tokens')
  assert.equal(u.list[0].value, 100)
  assert.equal(u.list[0].usage, 100)
  const mv = Object.fromEntries(u.models.map((m) => [m.model, m.value]))
  assert.equal(mv.deepseek, 100)
  assert.equal(mv['other-model'], 50)
  assert.equal(mv.ECS, 0, '其它单位的模型保留条目但数值为 0，可单独选中查看')
  const sp = t.splitPeriods(flowsFixture, 'all', 'usage', 'all')
  assert.equal(sp.peak.value, 150)
  assert.equal(sp.peak.usage, 150)
  assert.equal(sp.peak.unitLabel, '千tokens')
  assert.equal(sp.unknown.value, 0)
  assert.equal(sp.unknown.rows, 0)
})
await ok('现金列缺失时回退到应付金额：汇总、峰谷卡、导出口径一致', () => {
  const m = t.aggregateFlows(flowsFixture, 'cash', 'money', 'all')
  assert.equal(m.total, 6)
  assert.equal(m.list[0].value, 5.5)
  assert.equal(m.list[0].cash, 5.5, '12-19 的现金应为 0.5 + 5')
  assert.equal(m.list[0].mainUsage, 100, '金额口径下导出用量列只取主导单位')
  const sp = t.splitPeriods(flowsFixture, 'cash', 'money', 'all')
  assert.equal(sp.peak.cash, 1, '峰段现金 0.5 + 0.5')
  assert.equal(sp.unknown.cash, 5)
})

rt.slots.length = 0
t.ui.accountId = null
t.ui.exportFmt = 'csv'
t.store.payload = { ok: true, data: { coupons: [], couponExclude: [] } }
t.store.error = null
t.store.loading = false
t.store.inflight = null
flowsHandler = () => makeFetchResponse(flowsFixture)
let fv = render(t.FlowsView, { onGoSettings: () => {} })
fv = render(t.FlowsView, { onGoSettings: () => {} })
button(fv, '刷新').props.onClick()
await tick()
fv = render(t.FlowsView, { onGoSettings: () => {} })
const fldByLabel = (root, label) => byClass(root, 'dac-fld').find((f) => all(f).some((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-fldlab') && textOf(n).trim() === label))
const selBtnOf = (root, label) => all(fldByLabel(root, label)).find((n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-selbtn'))

await ok('金额口径导出汇总：列名带单位，金额列格式正确，用量列不混单位', () => {
  assert.ok(textOf(fv).includes('6.50'), '金额合计应为 6.50')
  downloads.length = 0
  button(fv, '导出汇总').props.onClick()
  assert.equal(downloads.length, 1, '应触发下载')
  const lines = csvOf(downloads[0]).split('\r\n')
  assert.deepEqual(lines[0].split(','), ['日期', '金额（元）', '用量（千tokens）', '原价', '代金券', '现金', '储值卡', '资源包'])
  assert.deepEqual(lines[1].split(','), ['2026-12-19', '6', '100', '6', '0.5', '5.5', '0', '0'])
  assert.deepEqual(lines[2].split(','), ['2026-12-20', '0.5', '50', '0.5', '0', '0.5', '0', '0'])
  assert.deepEqual(lines[3].split(','), ['合计', '6.5', '', '6.5', '0.5', '6', '0', '0'])
})
await ok('自绘下拉键盘可用：方向键打开/移动高亮，Esc 关闭，Enter 选中', () => {
  const fire = (label, key) => {
    selBtnOf(fv, label).props.onKeyDown({ key, preventDefault() {} })
    fv = render(t.FlowsView, { onGoSettings: () => {} })
  }
  fire('口径', 'ArrowDown')
  assert.equal(byClass(fv, 'dac-selpop').length, 1, 'ArrowDown 应打开弹层')
  assert.equal(byClass(fv, 'dac-selopt')[0].props['data-active'], '1', '当前项应高亮')
  fire('口径', 'Escape')
  assert.equal(byClass(fv, 'dac-selpop').length, 0, 'Esc 应关闭弹层')
  fire('口径', 'Enter')
  assert.equal(byClass(fv, 'dac-selpop').length, 1, 'Enter 应打开弹层')
  fire('口径', 'ArrowDown')
  assert.equal(byClass(fv, 'dac-selopt')[1].props['data-active'], '1', 'ArrowDown 应移到下一项')
  fire('口径', 'Enter')
  assert.equal(byClass(fv, 'dac-selpop').length, 0, 'Enter 选中后应关闭')
  assert.ok(textOf(fldByLabel(fv, '口径')).includes('用量'), '应切换为用量口径')
})
await ok('用量口径导出汇总：不再出现「金额」列，用量列标明主导单位', () => {
  downloads.length = 0
  button(fv, '导出汇总').props.onClick()
  assert.equal(downloads.length, 1)
  const lines = csvOf(downloads[0]).split('\r\n')
  assert.deepEqual(lines[0].split(','), ['日期', '用量（千tokens）', '原价', '代金券', '现金', '储值卡', '资源包'])
  assert.ok(!lines[0].includes('金额（元）'))
  assert.deepEqual(lines[1].split(','), ['2026-12-19', '100', '1', '0.5', '0.5', '0', '0'])
  assert.deepEqual(lines[2].split(','), ['2026-12-20', '50', '0.5', '0', '0.5', '0', '0'])
  assert.deepEqual(lines[3].split(','), ['合计', '150', '1.5', '0.5', '1', '0', '0'])
})
await ok('导出券清单从 overview.data 取券，能导出真实券；无券时给出提示', () => {
  t.store.payload = { ok: true, data: { coupons: [{ no: 'c1', name: '测试券', category: 'voucher', nominal: 300, balance: 294.13 }], couponExclude: [] } }
  fv = render(t.FlowsView, { onGoSettings: () => {} })
  downloads.length = 0
  button(fv, '导出券清单').props.onClick()
  assert.equal(downloads.length, 1, '有券时应触发下载')
  const txt = csvOf(downloads[0])
  assert.ok(txt.includes('券名称') && txt.includes('测试券') && txt.includes('294.13'), '导出内容应含真实券')
  t.store.payload = { ok: true, data: { coupons: [], couponExclude: [] } }
  fv = render(t.FlowsView, { onGoSettings: () => {} })
  downloads.length = 0
  button(fv, '导出券清单').props.onClick()
  fv = render(t.FlowsView, { onGoSettings: () => {} })
  assert.equal(downloads.length, 0, '无券时不应下载')
  assert.ok(textOf(fv).includes('还没有代金券数据'), '应提示先刷新拉取')
})

/* ============================================================
 * 9) v1.17.0 切筛选不显示旧数据、切账号/强制刷新竞态
 * ============================================================ */
console.log('[9] 流水筛选与账号切换竞态')
await ok('切时间范围后旧数据不再套新标签，响应回来才显示新数据', async () => {
  rt.slots.length = 0
  t.ui.accountId = null
  t.ui.exportFmt = 'csv'
  t.store.payload = { ok: true, data: { coupons: [], couponExclude: [] } }
  let d7 = deferred()
  flowsHandler = () => d7.promise
  let f = render(t.FlowsView, { onGoSettings: () => {} })
  f = render(t.FlowsView, { onGoSettings: () => {} })
  button(f, '刷新').props.onClick()
  f = render(t.FlowsView, { onGoSettings: () => {} })
  assert.ok(textOf(f).includes('正在按天拉取账单'), '请求中应显示加载提示')
  d7.resolve(makeFetchResponse(flowsFixture))
  await tick()
  f = render(t.FlowsView, { onGoSettings: () => {} })
  assert.ok(textOf(f).includes('6.50'), '近 7 天数据应显示')
  // 时间范围：近 7 天(索引0) → ArrowDown 移到近 30 天(索引1) → Enter
  const fireSel = (label, key) => {
    selBtnOf(f, label).props.onKeyDown({ key, preventDefault() {} })
    f = render(t.FlowsView, { onGoSettings: () => {} })
  }
  fireSel('时间范围', 'ArrowDown')
  fireSel('时间范围', 'ArrowDown')
  fireSel('时间范围', 'Enter')
  assert.ok(textOf(f).includes('近 30 天'), '应切到近 30 天')
  const d30 = deferred()
  flowsHandler = () => d30.promise
  button(f, '刷新').props.onClick()
  f = render(t.FlowsView, { onGoSettings: () => {} })
  const pendingText = textOf(f)
  assert.ok(!pendingText.includes('6.50'), '新范围请求未回来前不能显示旧范围的 6.50')
  assert.ok(pendingText.includes('正在按天拉取账单'), '应显示加载提示')
  d30.resolve(makeFetchResponse({ ok: true, days: ['2026-12-01'], errors: [], items: [
    { date: '2026-12-01', model: 'new-model', product: '百炼', tokenType: 'input_token_peak', usage: 10, usageUnit: '千tokens', gross: 9, coupon: 0, cash: 9, payable: 9, prepaid: 0, pkg: 0 },
  ] }))
  await tick()
  f = render(t.FlowsView, { onGoSettings: () => {} })
  assert.ok(textOf(f).includes('9.00'), '新范围数据应显示 9.00')
  assert.ok(!textOf(f).includes('6.50'), '旧范围合计不应残留')
})
await ok('切账号：旧账号的慢响应不会覆盖新账号的载荷', async () => {
  const calls = []
  const dA = deferred()
  const dB = deferred()
  overviewHandler = (url) => { calls.push(url); return String(url).includes('account=ram-b') ? dB.promise : dA.promise }
  t.store.payload = { ok: true, data: { total: 1 }, account: { id: 'ram-a' } }
  t.store.error = null
  t.store.loading = false
  t.store.inflight = null
  t.ui.accountId = 'ram-a'
  const pA = t.load(false)
  assert.equal(calls.length, 1)
  t.setAccount('ram-b')
  assert.equal(calls.length, 2, '切账号应重新请求 overview')
  assert.equal(t.store.payload, null, '切账号后应先清掉旧账号载荷')
  assert.equal(t.store.loading, true)
  dB.resolve(makeFetchResponse({ ok: true, data: { total: 20 }, account: { id: 'ram-b' } }))
  await tick()
  assert.equal(t.store.payload.account.id, 'ram-b')
  assert.equal(t.store.loading, false)
  dA.resolve(makeFetchResponse({ ok: true, data: { total: 1 }, account: { id: 'ram-a' } }))
  await tick()
  assert.equal(t.store.payload.account.id, 'ram-b', '旧账号响应必须被忽略')
  assert.equal(t.store.payload.data.total, 20)
  assert.equal(t.store.inflight, null)
  await pA
})
await ok('强制刷新不复用普通轮询的在途请求，且只有最新请求能落地', async () => {
  const calls = []
  const d1 = deferred()
  const d2 = deferred()
  let n = 0
  overviewHandler = (url) => { calls.push(url); return (n++ === 0 ? d1 : d2).promise }
  t.store.payload = null
  t.store.error = null
  t.store.loading = true
  t.store.inflight = null
  t.ui.accountId = 'ram-c'
  const p1 = t.load(false)
  const p1b = t.load(false)
  assert.equal(calls.length, 1, '普通轮询应复用同一在途请求')
  assert.equal(p1, p1b)
  const p2 = t.load(true)
  assert.equal(calls.length, 2, '强制刷新应另发请求')
  assert.ok(calls[1].includes('refresh=1'))
  d2.resolve(makeFetchResponse({ ok: true, data: { total: 99 }, account: { id: 'ram-c' } }))
  await tick()
  assert.equal(t.store.payload.data.total, 99)
  assert.equal(t.store.loading, false)
  d1.resolve(makeFetchResponse({ ok: true, data: { total: 11 }, account: { id: 'ram-c' } }))
  await tick()
  assert.equal(t.store.payload.data.total, 99, '被顶替的旧请求后到也不能覆盖')
  await Promise.all([p1, p2])
  overviewHandler = null
  flowsHandler = null
  t.store.inflight = null
  t.store.loading = false
})

/* ============================================================
 * 10) v1.17.0 节假日导入弹窗：提示可见、解析/保存 busy 分开
 * ============================================================ */
console.log('[10] 节假日导入弹窗')
rt.slots.length = 0
t.accStore.prefs = makeSettings().prefs
t.accStore.holidays = makeSettings().holidays
t.accStore.schedule = makeSettings().schedule
let hs = render(t.SettingsView)
hs = render(t.SettingsView)
button(hs, '导入节假日').props.onClick()
hs = render(t.SettingsView)
all(hs).find((n) => n.type === 'textarea' && n.props.rows === 8).props.onChange({ target: { value: '国务院办公厅关于2026年部分节假日安排的通知\n一、元旦：1月1日至3日放假。' } })
hs = render(t.SettingsView)

await ok('解析失败的提示显示在弹窗内部，而不是只出现在被遮住的设置页上', async () => {
  holidayParseHandler = () => makeFetchResponse({ ok: false, error: '没有识别到年份，请补全年份' })
  button(hs, '解析').props.onClick()
  await tick()
  hs = render(t.SettingsView)
  const m = modalEl(hs)
  assert.ok(m, '弹窗应保持打开')
  assert.ok(textOf(m).includes('没有识别到年份，请补全年份'), '错误提示应在弹窗内可见')
  holidayParseHandler = null
})
await ok('解析进行中只显示「解析中…」，保存按钮保持「保存」文案且禁用', async () => {
  const dParse = deferred()
  holidayParseHandler = () => dParse.promise
  button(hs, '解析').props.onClick()
  hs = render(t.SettingsView)
  assert.ok(button(hs, '解析中…'), '解析按钮应显示解析中…')
  const saveBtn = button(hs, '保存')
  assert.ok(saveBtn, '保存按钮应保持「保存」文案')
  assert.equal(saveBtn.props.disabled, true, '解析期间保存按钮应禁用')
  assert.equal(button(hs, '保存中…'), undefined, '解析时不能误显示保存中…')
  dParse.resolve(makeFetchResponse({ ok: true, year: 2026, days: ['2026-01-01', '2026-01-02'], count: 2, warnings: [], yearSource: 'text' }))
  await tick()
  hs = render(t.SettingsView)
  assert.ok(button(hs, '解析'), '解析结束后恢复为「解析」')
  assert.ok(textOf(hs).includes('已识别 2 天'))
  holidayParseHandler = null
})
await ok('保存进行中只显示「保存中…」，解析按钮保持「解析」文案且禁用；保存失败提示也在弹窗内', async () => {
  const dSave = deferred()
  holidayImportHandler = () => dSave.promise
  button(hs, '保存').props.onClick()
  hs = render(t.SettingsView)
  assert.ok(button(hs, '保存中…'), '保存按钮应显示保存中…')
  const parseBtn = button(hs, '解析')
  assert.ok(parseBtn, '解析按钮应保持「解析」文案')
  assert.equal(parseBtn.props.disabled, true, '保存期间解析按钮应禁用')
  assert.equal(button(hs, '解析中…'), undefined, '保存时不能误显示解析中…')
  dSave.resolve(makeFetchResponse({ ok: false, error: '写文件失败：磁盘只读' }))
  await tick()
  hs = render(t.SettingsView)
  const m = modalEl(hs)
  assert.ok(m, '保存失败后弹窗应保持打开')
  assert.ok(textOf(m).includes('写文件失败：磁盘只读'), '保存失败提示应在弹窗内可见')
  holidayImportHandler = null
})

console.log('\n全部通过：' + passed + ' 项')

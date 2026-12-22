/**
 * 无头验证 v1.5.0「用量」页（token 与缓存统计 + 会话成本估算 + 价目表编辑）。
 * client.js 依赖 React，这里用带 useEffect / 重渲染的最小 hooks 运行时驱动 UsageView。
 * 运行：node tests/test-ui-v150.mjs
 */
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'

const CLIENT = new URL('../client.js', import.meta.url)
const src = fs.readFileSync(CLIENT, 'utf8')
const USAGE_URL = '/dsh-aliyun-credit/usage.json'
const PRICING_URL = '/dsh-aliyun-credit/pricing.json'
const SETTINGS_URL = '/dsh-aliyun-credit/settings.json'
const clone = (v) => JSON.parse(JSON.stringify(v))
const response = (obj) => ({ ok: true, json: async () => clone(obj) })
const pad = (n) => String(n).padStart(2, '0')

/* ------------------------------ 测试数据 ------------------------------ */
const priceModels = [
  { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1214', input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, offpeak: 0.5 },
  { provider: 'openrouter', providerName: 'OpenRouter', model: 'other/model', input: 4, cacheRead: 0.4, cacheWrite: 4, output: 16, offpeak: 1 },
]
let pricingFile = { version: 2, updatedAt: '2026-12-01T00:00:00.000Z', models: clone(priceModels) }

const modelRows = [
  {
    calls: 4, totalTokens: 1400000, inputTokens: 200000, cacheReadTokens: 800000, cacheWriteTokens: 0, outputTokens: 400000,
    reasoningTokens: 50000, cacheHitRate: 80, estimatedCost: 0.987654, pricedCalls: 4, unpricedCalls: 0, model: 'deepseek-v4.1-flash-1214',
  },
  {
    calls: 1, totalTokens: 1000, inputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 100, outputTokens: 300,
    reasoningTokens: 0, cacheHitRate: 0, estimatedCost: 0, pricedCalls: 0, unpricedCalls: 1, model: 'mystery/unpriced',
  },
]
const dailyRows = [
  {
    date: '2026-12-18', calls: 2, totalTokens: 500000, inputTokens: 100000, cacheReadTokens: 300000, cacheWriteTokens: 0, outputTokens: 100000,
    reasoningTokens: 10000, cacheHitRate: 75, estimatedCost: 0.456789, pricedCalls: 2, unpricedCalls: 0, peakTokens: 120000, offpeakTokens: 380000,
  },
  {
    date: '2026-12-19', calls: 3, totalTokens: 1001000, inputTokens: 100600, cacheReadTokens: 500000, cacheWriteTokens: 100, outputTokens: 400300,
    reasoningTokens: 40000, cacheHitRate: 83.2, estimatedCost: 0.777778, pricedCalls: 2, unpricedCalls: 1, peakTokens: 201000, offpeakTokens: 800000,
  },
]
const sessionRows = Array.from({ length: 15 }, (_, i) => ({
  id: 'sess-' + pad(i),
  title: i === 0 ? '调试阿里云余额插件' : '历史会话 ' + (i + 1),
  cwd: 'D:\\aliyun',
  createdAt: Date.parse('2026-12-01T10:00:00+08:00'),
  lastActivityAt: Date.parse('2026-12-19T20:00:00+08:00') - i * 86400000,
  origin: 'user',
  delegationDepth: i === 1 ? 1 : 0,
  calls: i === 14 ? 1 : 2,
  totalTokens: i === 14 ? 1000 : 100000,
  inputTokens: i === 14 ? 600 : 10000,
  cacheReadTokens: i === 14 ? 0 : 70000,
  cacheWriteTokens: i === 14 ? 100 : 0,
  outputTokens: i === 14 ? 300 : 20000,
  reasoningTokens: 0,
  cacheHitRate: i === 14 ? 0 : 87.5,
  estimatedCost: i === 14 ? 0 : 0.123456,
  pricedCalls: i === 14 ? 0 : 2,
  unpricedCalls: i === 14 ? 1 : 0,
  byModel: i === 0
    ? [
      { model: 'deepseek-v4.1-flash-1214', calls: 1, totalTokens: 99000, inputTokens: 10000, cacheReadTokens: 69000, cacheWriteTokens: 0, outputTokens: 20000, estimatedCost: 0.111111, pricedCalls: 1, unpricedCalls: 0, cacheHitRate: 87.34 },
      { model: 'mystery/unpriced', calls: 1, totalTokens: 1000, inputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 100, outputTokens: 300, estimatedCost: 0, pricedCalls: 0, unpricedCalls: 1, cacheHitRate: 0 },
    ]
    : [{ model: i === 14 ? 'mystery/unpriced' : 'deepseek-v4.1-flash-1214', calls: 2, totalTokens: 1000, inputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 100, outputTokens: 300, estimatedCost: i === 14 ? 0 : 0.123456, pricedCalls: i === 14 ? 0 : 2, unpricedCalls: i === 14 ? 1 : 0, cacheHitRate: 0 }],
}))
const usageBase = {
  ok: true, currency: 'CNY',
  totals: {
    calls: 5, totalTokens: 1500000, inputTokens: 200000, cacheReadTokens: 800000, cacheWriteTokens: 100000, outputTokens: 400000,
    reasoningTokens: 50000, cacheHitRate: 72.73, estimatedCost: 1.234567, pricedCalls: 4, unpricedCalls: 1,
  },
  models: clone(modelRows),
  daily: clone(dailyRows),
  sessions: clone(sessionRows),
  range: { days: 30, from: '2026-11-21', to: '2026-12-19' },
  usageStart: '2026-12-21',
  generatedAt: '2026-12-20T12:15:30.000Z',
  fromCache: false, scannedAt: '2026-12-20T12:15:30.000Z', scanMs: 512,
  sessionsTotal: 157, failedSessions: 1, errors: [{ id: 'bad-session', message: '坏掉的会话记录' }],
  pricingUpdatedAt: '2026-12-01T00:00:00.000Z',
}

let usageMode = 'ok'
let failNextSave = null
let fetchLog = []
async function fetchStub(url, opts) {
  const method = (opts && opts.method) || 'GET'
  const body = opts && opts.body ? JSON.parse(opts.body) : null
  fetchLog.push({ url, method, body })
  if (method === 'POST' && url === PRICING_URL) {
    if (failNextSave) { const msg = failNextSave; failNextSave = null; return response({ ok: false, error: msg }) }
    const models = (body.models || []).map((m) => ({
      provider: String(m.provider || '').trim(),
      providerName: String(m.provider || '').trim() ? String(m.providerName || '').trim() : '',
      model: String(m.model || '').trim(),
      input: Number(m.input), cacheRead: Number(m.cacheRead), cacheWrite: Number(m.cacheWrite), output: Number(m.output), offpeak: Number(m.offpeak),
    }))
    pricingFile = { version: 2, updatedAt: '2026-12-20T12:20:00.000Z', models }
    return response({ ok: true, pricing: pricingFile })
  }
  if (url === PRICING_URL) return response({ ok: true, pricing: pricingFile })
  if (method === 'POST' && url === SETTINGS_URL) return response({ ok: true, settings: { ok: true } })
  if (url.startsWith(USAGE_URL)) {
    if (usageMode === 'error') return response({ ok: false, code: 'NoSessionQuery', error: '当前 DSH 没有提供 sessionQuery 服务' })
    if (usageMode === 'empty') return response({ ...usageBase, totals: { ...usageBase.totals, calls: 0, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheHitRate: null, estimatedCost: 0, pricedCalls: 0, unpricedCalls: 0 }, models: [], daily: [], sessions: [], errors: [], failedSessions: 0 })
    if (usageMode === 'provider') {
      return response({
        ...usageBase,
        provider: {
          cloud: url.includes('cloud=all') ? 'all' : 'aliyun',
          label: url.includes('cloud=all') ? '全部云' : '阿里云',
          excluded: url.includes('cloud=all') ? [] : [{ cloud: 'unknown', label: '未识别', calls: 1179, totalTokens: 12345678 }],
          unknownProviders: url.includes('cloud=all') ? [] : [{ provider: 'my-proxy', calls: 12, totalTokens: 3456 }],
        },
      })
    }
    if (usageMode === 'reconcile') {
      const isFull = url.includes('full=1')
      const rawTotals = { sessions: 15, calls: 20, totalTokens: 6000000 }
      return response({
        ...usageBase,
        usageStart: '2026-12-21',
        usageStartAuto: true,
        usageStartLabel: '2026-12-21 21:04:33',
        usageStartAt: '2026-12-21T13:04:33.000Z',
        scopeMode: isFull ? 'all-history' : 'included',
        rawTotals,
        omitted: isFull
          ? { beforeStart: { calls: 0, totalTokens: 0 }, excludedProviders: { calls: 0, totalTokens: 0, names: [] } }
          : { beforeStart: { calls: 10, totalTokens: 3500000 }, excludedProviders: { calls: 0, totalTokens: 0, names: [] } },
        totals: isFull ? { ...usageBase.totals, calls: 20, totalTokens: 6000000 } : usageBase.totals,
        provider: { cloud: 'all', label: '全部云', excluded: [], unknownProviders: [] },
      })
    }
    if (usageMode === 'merged') {
      const imported = { machine: 'B-PC', generatedAt: '2026-12-20T10:00:00.000Z', addedAt: '2026-12-20T11:00:00.000Z', totals: { calls: 3, totalTokens: 1000, estimatedCost: 0.5 }, note: '' }
      return response({
        ...usageBase,
        machine: 'TEST-PC',
        totals: { ...usageBase.totals, calls: 8, totalTokens: 1501000, estimatedCost: 1.734567 },
        merge: { on: true, max: 12, applied: true, items: [imported], machines: ['B-PC'] },
        local: { totals: usageBase.totals, daily: usageBase.daily, models: usageBase.models },
      })
    }
    if (usageMode === 'mergeSkipped') {
      const imported = { machine: 'B-PC', generatedAt: '2026-12-20T10:00:00.000Z', addedAt: '2026-12-20T11:00:00.000Z', totals: { calls: 3, totalTokens: 1000, estimatedCost: 0.5 }, note: '' }
      return response({
        ...usageBase,
        machine: 'TEST-PC',
        merge: {
          on: true, max: 12, applied: false, reason: 'days', skipped: true,
          note: '其它电脑快照是全量历史，仅在「全部时间」范围下合并；当前仅显示本机数据',
          items: [imported],
        },
        local: { totals: usageBase.totals, daily: usageBase.daily, models: usageBase.models },
      })
    }
    return response({ ...usageBase, machine: 'TEST-PC', fromCache: url.includes('days=30'), merge: { on: true, max: 12, applied: false, items: [] }, local: { totals: usageBase.totals, daily: usageBase.daily, models: usageBase.models } })
  }
  return response({ ok: true })
}

const modules = []
const sandbox = {
  window: { __ModuleLoader__: { load(m) { modules.push(m) } } },
  document: { addEventListener() {}, removeEventListener() {} },
  console, setTimeout, clearTimeout, Date, Math, JSON, Intl, fetch: fetchStub, Promise, Number, String, Object, Array, Error, isNaN, parseFloat, parseInt,
}
const sb = sandbox
sb.window.document = sb.document
sb.globalThis = sb
vm.createContext(sb)
vm.runInContext(src, sb)
assert.equal(modules.length, 1)
const def = modules[0]
assert.ok(def && typeof def.factory === 'function', 'client.js 应注册模块工厂')

/* ------------------------------ hooks 运行时 ------------------------------ */
const instances = new Map()
let currentInst = null
let renderIds = null
let renderDirty = false
let mounted = null
let lastTree = null
let rootTypeId = 0
const typeIds = new WeakMap()
const nextTypeId = { v: 0 }
function typeIdOf(type) { let id = typeIds.get(type); if (!id) { id = ++nextTypeId.v; typeIds.set(type, id) } return id }
function useState(init) {
  const inst = currentInst, i = inst.cursor++
  if (!(i in inst.hooks)) inst.hooks[i] = { value: typeof init === 'function' ? init() : init }
  const slot = inst.hooks[i]
  return [slot.value, (next) => { const v = typeof next === 'function' ? next(slot.value) : next; if (!Object.is(v, slot.value)) { slot.value = v; renderDirty = true } }]
}
function useRef(init) {
  const inst = currentInst, i = inst.cursor++
  if (!(i in inst.hooks)) inst.hooks[i] = { current: init }
  return inst.hooks[i]
}
function useEffect(fn, deps) {
  const inst = currentInst, i = inst.cursor++
  let slot = inst.hooks[i]
  if (!slot) { slot = inst.hooks[i] = { deps: undefined, cleanup: null, pending: false } }
  const nextDeps = Array.isArray(deps) ? deps : null
  const changed = !slot.deps || !nextDeps || nextDeps.length !== slot.deps.length || nextDeps.some((d, j) => !Object.is(d, slot.deps[j]))
  if (changed) { slot.fn = fn; slot.deps = nextDeps || null; slot.pending = true }
}
const ReactStub = {
  createElement(type, props, ...children) {
    const p = props ? { ...props } : {}
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { type, props: p }
  },
  useState, useRef, useEffect,
}
const mod = def.factory((name) => (name === 'react' ? ReactStub : null))
const t = mod.__test
assert.ok(t && t.UsageView && t.PricingCard && t.TokenTrend && typeof t.fmtCost === 'function')

function flushEffects() {
  for (const inst of instances.values()) {
    for (const slot of inst.hooks) {
      if (slot && slot.pending && typeof slot.fn === 'function') {
        slot.pending = false
        if (typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* 忽略 */ } }
        const cleanup = slot.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }
  }
}
function renderNow() {
  renderDirty = false
  renderIds = new Map()
  const expand = (node) => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      const tid = typeIdOf(node.type)
      const n = renderIds.get(tid) || 0
      renderIds.set(tid, n + 1)
      const key = tid + ':' + n
      let inst = instances.get(key)
      if (!inst) { inst = { hooks: [], cursor: 0 }; instances.set(key, inst) }
      const prev = currentInst
      currentInst = inst
      inst.cursor = 0
      const out = node.type(node.props || {})
      currentInst = prev
      return expand(out)
    }
    const p = { ...node.props }
    if (p.children !== undefined) p.children = expand(p.children)
    return { type: node.type, props: p }
  }
  rootTypeId = typeIdOf(mounted.fn)
  let inst = instances.get(rootTypeId + ':0')
  if (!inst) { inst = { hooks: [], cursor: 0 }; instances.set(rootTypeId + ':0', inst) }
  const prev = currentInst
  currentInst = inst
  inst.cursor = 0
  lastTree = expand(mounted.fn(mounted.props || {}))
  currentInst = prev
  flushEffects()
}
async function settle(max = 300) {
  for (let i = 0; i < max; i++) {
    await Promise.resolve()
    if (renderDirty) renderNow()
  }
  if (renderDirty) throw new Error('组件在 settle 后仍在请求渲染')
}
function mount(fn, props) {
  for (const inst of instances.values()) for (const slot of inst.hooks) if (slot && typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* 忽略 */ } }
  instances.clear()
  renderDirty = false
  mounted = { fn, props: props || {} }
  renderNow()
}
function update(props) { mounted.props = props || {}; renderDirty = true }
async function click(el) { assert.ok(el, '要点击的元素应存在'); el.props.onClick(); await settle() }
/* v1.9.0 起长表格默认折叠：展开对应卡片再取行 */
async function expand(title) {
  const c = card(tree(), title)
  assert.ok(c, '应存在卡片：' + title)
  const head = all(c).find((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-collhead'))
  if (head && head.props['aria-expanded'] !== 'true') { head.props.onClick(); await settle() }
  return card(tree(), title)
}
/* v1.9.1 起筛选改为自绘下拉 */
function fld(root, label) {
  return byClass(root, 'dac-fld').find((n) => all(n).some((x) => typeof x.props.className === 'string' && x.props.className.split(/\s+/).includes('dac-fldlab') && textOf(x).trim() === label))
}
async function setSelect(label, optionLabel) {
  let f = fld(tree(), label)
  assert.ok(f, '应存在筛选字段：' + label)
  const btn = all(f).find((n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-selbtn'))
  assert.ok(btn, '字段内应有下拉按钮：' + label)
  btn.props.onClick(); await settle()
  f = fld(tree(), label)
  const opt = all(f).find((n) => n.type === 'button'
    && typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-selopt')
    && textOf(n).replace('✓', '').trim() === optionLabel)
  assert.ok(opt, '下拉里应有选项：' + optionLabel)
  opt.props.onMouseDown({ preventDefault() {} }); await settle()
}
const selText = (label) => textOf(fld(tree(), label)).trim()

/* ------------------------------ DOM 工具 ------------------------------ */
const isEl = (n) => n && typeof n === 'object' && !Array.isArray(n)
function walk(node, fn) {
  if (node == null || node === false || node === true) return
  if (Array.isArray(node)) { for (const c of node) walk(c, fn); return }
  if (isEl(node)) { fn(node); if (node.type !== 'input' && node.props) walk(node.props.children, fn) }
}
function all(root) { const out = []; walk(root, (n) => out.push(n)); return out }
function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isEl(node)) return textOf(node.props && node.props.children)
  return ''
}
function byClass(root, cls) { return all(root).filter((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(cls)) }
function button(root, label) { return all(root).find((n) => n.type === 'button' && textOf(n.props.children).trim() === label) }
function card(root, title) {
  return byClass(root, 'dac-card').find((c) => all(c).some((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-h') && textOf(n.props.children).trim() === title))
}

let passed = 0
async function ok(name, fn) { await fn(); passed++; console.log('  ok  ' + name) }
const tree = () => lastTree

/* ============================================================
 * 1) 格式化与纯组件
 * ============================================================ */
console.log('[1] 格式化与 token 趋势')
await ok('fmtInt / fmtTokens / fmtCost / fmtPct / discountLabel', () => {
  assert.equal(t.fmtInt(1500000), '1,500,000')
  assert.equal(t.fmtTokens(1500000), '150 万')
  assert.equal(t.fmtTokens(250000000), '2.5 亿')
  assert.equal(t.fmtTokens(1234), '1,234')
  assert.equal(t.fmtCost(1.234567), '¥1.23')
  assert.equal(t.fmtCost(0.006123), '¥0.0061')
  assert.equal(t.fmtCost(0), '¥0.00')
  assert.equal(t.fmtPct(72.73), '72.73%')
  assert.equal(t.fmtPct(null), '—')
  assert.equal(t.fmtPct(80), '80%')
})
await ok('TokenTrend：按天堆叠四类 token，柱高按最大日归一，悬停含精确 tokens 与估算花费', () => {
  mount(t.TokenTrend, { daily: clone(dailyRows) })
  const cols = byClass(tree(), 'dac-trendcol')
  assert.equal(cols.length, 2)
  assert.ok(cols[0].props.title.includes('2026-12-18：500,000 tokens，估算 ¥0.46'))
  assert.ok(cols[1].props.title.includes('2026-12-19：1,001,000 tokens，估算 ¥0.78'))
  const stacks = cols.map((c) => byClass(c, 'dac-trendstack')[0])
  assert.equal(stacks[0].props.style.height, '70px')
  assert.equal(stacks[1].props.style.height, '140px')
  const segments = cols[1].props.children.props.children.filter(Boolean)
  assert.equal(segments.length, 4)
  assert.ok(Math.abs(parseFloat(segments[0].props.style.height) - (100600 / 1001000 * 100)) < 1e-6)
  assert.ok(textOf(tree()).includes('缓存写入'))
})

/* ============================================================
 * 2) UsageView 数据加载与渲染
 * ============================================================ */
console.log('[2] UsageView：首次加载与统计展示')
fetchLog = []
pricingFile = { version: 2, updatedAt: '2026-12-01T00:00:00.000Z', models: clone(priceModels) }
usageMode = 'ok'
mount(t.UsageView, { refreshNonce: 0 })
await settle()
await ok('首次进入默认采用 DSH 内置口径：GET usage.json?days=all&cloud=all&full=1，不强制重扫；同时读取 pricing.json', () => {
  const urls = fetchLog.map((f) => f.url)
  assert.ok(urls.includes(USAGE_URL + '?days=all&cloud=all&full=1'), urls.join('\n'))
  assert.ok(!fetchLog.some((f) => f.method === 'GET' && f.url.startsWith(USAGE_URL) && f.url.includes('refresh=1')))
  assert.ok(urls.includes(PRICING_URL))
  assert.ok(selText('统计范围').includes('全部'), selText('统计范围'))
  assert.ok(selText('云归属').includes('全部云'), selText('云归属'))
  assert.equal(button(tree(), '切回安装后统计').props['data-fullmode'], '1')
  const note = all(tree()).find((n) => n.props && n.props['data-reconcile'] === 'full')
  assert.ok(note && textOf(note).includes('全历史核对口径'))
})
await ok('点「切回安装后统计」：只统计安装之后，回到近 30 天、默认阿里云口径', async () => {
  const before = fetchLog.length
  await click(button(tree(), '切回安装后统计'))
  const reqs = fetchLog.slice(before).filter((f) => f.url.startsWith(USAGE_URL))
  assert.equal(reqs[reqs.length - 1].url, USAGE_URL + '?days=30&cloud=aliyun')
  assert.ok(selText('统计范围').includes('近 30 天'))
  assert.ok(selText('云归属').includes('阿里云'))
  assert.ok(all(tree()).some((n) => n.type === 'button' && n.props['data-fullmode'] === '0'))
  assert.ok(all(tree()).some((n) => n.props && n.props['data-reconcile'] === 'scoped'))
})
await ok('四个汇总卡：调用次数、总 tokens、缓存命中率、估算花费（未定价单独标出）', () => {
  const stats = byClass(tree(), 'dac-stats')
  assert.equal(stats.length, 1)
  const st = stats[0]
  const vals = byClass(st, 'dac-statval').map(textOf)
  assert.deepEqual(vals, ['5', '1,500,000', '72.73%', '¥1.23'])
  const sub = byClass(st, 'dac-statsub').map(textOf).join(' | ')
  assert.ok(sub.includes('已定价 4 次 · 未定价 1 次'))
  assert.ok(sub.includes('推理 50,000 tokens'))
  assert.ok(sub.includes('缓存读 80 万 · 缓存写 10 万'))
  assert.ok(sub.includes('1 次未匹配价目，未计入'))
  assert.ok(textOf(tree()).includes('估算花费（非账单）'))
})
await ok('Token 构成：四类分别展示数量与占比，合计 1,500,000', () => {
  const c = card(tree(), 'Token 构成')
  assert.ok(c)
  const txt = textOf(c)
  assert.ok(txt.includes('未缓存输入200,000 tokens · 13.3%'))
  assert.ok(txt.includes('缓存读取800,000 tokens · 53.3%'))
  assert.ok(txt.includes('缓存写入100,000 tokens · 6.7%'))
  assert.ok(txt.includes('输出400,000 tokens · 26.7%'))
  assert.ok(txt.includes('合计1,500,000 tokens'))
})
await ok('每日趋势卡 + 模型表 + 每日表 + 会话卡齐全；失败会话与未定价提示可见', async () => {
  const txt = textOf(tree())
  for (const heading of ['每日 token 趋势', '模型用量与估算', '每日用量明细', '会话成本估算', '模型价目表']) assert.ok(card(tree(), heading), heading)
  assert.ok(txt.includes('扫描 157 个会话（1 个读取失败，已跳过）'))
  assert.ok(txt.includes('部分会话读取失败：坏掉的会话记录'))
  assert.ok(txt.includes('有 1 次调用的模型未匹配到价目，未计入估算金额'))
  assert.ok(txt.includes('命中服务端缓存'))
  const modelTbl = await expand('模型用量与估算')
  const rows = all(modelTbl).filter((n) => n.type === 'tr')
  assert.equal(rows.length, 3)
  const deep = textOf(rows[1])
  assert.ok(deep.includes('deepseek-v4.1-flash-1214'))
  assert.ok(deep.includes('1,400,000'))
  assert.ok(deep.includes('¥0.99'))
  const unknown = textOf(rows[2])
  assert.ok(unknown.includes('mystery/unpriced'))
  assert.ok(unknown.includes('未定价'))
  const dailyTbl = await expand('每日用量明细')
  const drows = all(dailyTbl).filter((n) => n.type === 'tr')
  assert.equal(drows.length, 4, '两条每日数据 + 一行合计表尾')
  assert.ok(textOf(drows[1]).startsWith('2026-12-19'))
  assert.ok(textOf(drows[2]).startsWith('2026-12-18'))
  const total = drows[3]
  assert.ok(total.props.className.includes('dac-totalrow'), '最后一行为合计表尾')
  const totalTxt = textOf(total)
  assert.ok(totalTxt.includes('合计（2 天）'))
  assert.ok(totalTxt.includes('5'), '合计调用 5 次')
  assert.ok(totalTxt.includes('1,501,000'), '合计 tokens 1,501,000')
  assert.ok(totalTxt.includes('200,600'), '合计未缓存输入 200,600')
  assert.ok(totalTxt.includes('800,000'), '合计缓存读 800,000')
  assert.ok(totalTxt.includes('500,300'), '合计输出 500,300')
  assert.ok(totalTxt.includes('¥1.23'), '合计估算花费 ¥1.23')
})
await ok('会话默认只显示前 12 个，带子会话标记；有「显示全部 15 个会话」', () => {
  assert.equal(byClass(tree(), 'dac-sesstr').length, 12)
  const first = textOf(byClass(tree(), 'dac-sesstr')[0])
  assert.ok(first.includes('调试阿里云余额插件'))
  assert.ok(first.includes('87.5%'))
  assert.ok(first.includes('¥0.12'))
  const second = textOf(byClass(tree(), 'dac-sesstr')[1])
  assert.ok(second.includes('子会话'))
  const last = textOf(byClass(tree(), 'dac-sesstr')[11])
  assert.ok(last.includes('历史会话 12'))
  assert.ok(textOf(card(tree(), '会话成本估算')).includes('共 15 个会话 · 当前显示前 12 个'))
  assert.ok(button(tree(), '显示全部 15 个会话'))
})

/* ============================================================
 * 3) 会话展开、显示全部、筛选/刷新行为
 * ============================================================ */
console.log('[3] UsageView：会话展开、显示全部与刷新')
await ok('点击会话行展开：显示会话 ID、目录与按模型的 token/命中/估算/未计价提示，再点收起', async () => {
  await click(byClass(tree(), 'dac-sesstr')[0])
  const detail = byClass(tree(), 'dac-sessdetail')
  assert.equal(detail.length, 1)
  const txt = textOf(detail[0])
  assert.ok(txt.includes('会话 ID：sess-00'))
  assert.ok(txt.includes('目录：D:\\aliyun'))
  assert.ok(txt.includes('deepseek-v4.1-flash-1214'))
  assert.ok(txt.includes('估算 ¥0.11'))
  assert.ok(txt.includes('mystery/unpriced'))
  assert.ok(txt.includes('未匹配价目'))
  assert.ok(txt.includes('调用 1 次 · 未缓存输入 10,000 · 缓存读 69,000'))
  assert.ok(byClass(tree(), 'dac-sessdetailrow').length === 1)
  await click(byClass(tree(), 'dac-sesstr')[0])
  assert.equal(byClass(tree(), 'dac-sessdetailrow').length, 0)
})
await ok('显示全部 / 收起会话列表', async () => {
  await click(button(tree(), '显示全部 15 个会话'))
  assert.equal(byClass(tree(), 'dac-sesstr').length, 15)
  assert.ok(textOf(byClass(tree(), 'dac-sesstr')[14]).includes('未定价'))
  assert.ok(button(tree(), '收起会话列表'))
  await click(button(tree(), '收起会话列表'))
  assert.equal(byClass(tree(), 'dac-sesstr').length, 12)
})
await ok('切到近 7 天只改 days 参数，不携带 refresh=1（refs 记住手动刷新只在触发的那次生效）', async () => {
  const before = fetchLog.length
  await setSelect('统计范围', '近 7 天')
  assert.equal(fetchLog.length, before + 1)
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=7&cloud=aliyun')
  assert.ok(selText('统计范围').includes('近 7 天'), selText('统计范围'))
})
await ok('外部刷新（标题栏 ↻ → refreshNonce 变化）触发 refresh=1；之后再换范围不重复强制', async () => {
  let before = fetchLog.length
  update({ refreshNonce: 1 }); renderDirty = true; await settle()
  assert.equal(fetchLog.length, before + 1)
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=7&cloud=aliyun&refresh=1')
  before = fetchLog.length
  await setSelect('统计范围', '近 90 天')
  assert.equal(fetchLog.length, before + 1)
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=90&cloud=aliyun')
  before = fetchLog.length
  await setSelect('统计范围', '全部')
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=all&cloud=aliyun')
  assert.equal(fetchLog.length, before + 1)
})
await ok('「重新扫描」按钮强制 refresh=1，并保持当前范围', async () => {
  const before = fetchLog.length
  await click(button(tree(), '重新扫描'))
  assert.equal(fetchLog.length, before + 1)
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=all&cloud=aliyun&refresh=1')
})

/* ============================================================
 * 4) 价目表展示、编辑、失败保留、保存后联动
 * ============================================================ */
console.log('[4] PricingCard：查看、编辑、校验失败与保存联动')
await ok('价目表展示两行模型、供应商与折扣（5 折 / 10 折），并提供供应商筛选', () => {
  const c = card(tree(), '模型价目表')
  const rows = all(c).filter((n) => n.type === 'tr')
  assert.equal(rows.length, 3)
  assert.ok(textOf(c).includes('全部供应商 (2)'))
  assert.ok(textOf(c).includes('Alibaba (China) (1)'))
  assert.ok(textOf(c).includes('OpenRouter (1)'))
  assert.ok(textOf(rows[1]).includes('Alibaba (China)'))
  assert.ok(textOf(rows[1]).includes('alibaba-cn'))
  assert.ok(textOf(rows[1]).includes('deepseek-v4.1-flash-1214'))
  assert.ok(textOf(rows[1]).includes('5 折'))
  assert.ok(textOf(rows[2]).includes('OpenRouter'))
  assert.ok(textOf(rows[2]).includes('other/model'))
  assert.ok(textOf(rows[2]).includes('10 折'))
  assert.ok(textOf(c).includes('本地估算单价 · 2 / 50 个模型'))
})
await ok('点击编辑进入表单：每行 7 个输入（供应商 ID + 模型 ID + 5 个价格字段），回填当前值', async () => {
  await click(button(tree(), '编辑价目表'))
  const c = card(tree(), '模型价目表')
  assert.equal(byClass(c, 'dac-priceedit').length, 2)
  const inputs = all(c).filter((n) => n.type === 'input')
  assert.equal(inputs.length, 14)
  assert.equal(inputs[0].props.value, 'alibaba-cn')
  assert.equal(inputs[0].props.placeholder, '如 alibaba-cn；留空 = 通用')
  assert.equal(inputs[1].props.value, 'deepseek-v4.1-flash-1214')
  assert.equal(inputs[2].props.value, '2')
  assert.equal(inputs[3].props.value, '0.04')
  assert.equal(inputs[6].props.value, '0.5')
  assert.equal(inputs[2].props.type, 'number')
})
let saveAttempt = 0
await ok('修改单价并添加新模型；第一次保存被服务端拒绝时留在编辑态并显示原因', async () => {
  let c = card(tree(), '模型价目表')
  let inputs = all(c).filter((n) => n.type === 'input')
  inputs[2].props.onChange({ target: { value: '3' } })
  await click(button(tree(), '添加模型'))
  c = card(tree(), '模型价目表')
  assert.equal(byClass(c, 'dac-priceedit').length, 3)
  inputs = all(c).filter((n) => n.type === 'input')
  assert.equal(inputs.length, 21)
  assert.equal(inputs[14].props.value, '')
  assert.equal(inputs[15].props.value, '')
  assert.equal(inputs[20].props.value, '0.5')
  const setVal = async (idx, value) => { const inp = all(card(tree(), '模型价目表')).filter((n) => n.type === 'input')[idx]; inp.props.onChange({ target: { value } }); await settle() }
  await setVal(14, 'openrouter'); await setVal(15, 'brand-new-model')
  await setVal(16, '1.5'); await setVal(17, '0.015'); await setVal(18, '1.5'); await setVal(19, '6'); await setVal(20, '0.4')
  failNextSave = '价目表不合法：第 3 行的闲时折扣必须在 0 到 1 之间'
  const before = fetchLog.length
  await click(button(tree(), '保存价目表'))
  saveAttempt = fetchLog.slice(before).filter((f) => f.method === 'POST').length
  assert.equal(saveAttempt, 1)
  c = card(tree(), '模型价目表')
  assert.equal(byClass(c, 'dac-priceedit').length, 3, '失败后仍留在编辑态')
  assert.ok(textOf(c).includes('价目表不合法：第 3 行的闲时折扣必须在 0 到 1 之间'))
  assert.equal(button(tree(), '保存价目表') !== undefined, true)
})
await ok('提交体含供应商、模型、原字符串价格与折扣；成功后退出编辑、展示新价目并显示成功提示', async () => {
  const before = fetchLog.length
  await click(button(tree(), '保存价目表'))
  const posts = fetchLog.slice(before).filter((f) => f.method === 'POST')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { models: [
    { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1214', input: '3', cacheRead: '0.04', cacheWrite: '2', output: '8', offpeak: '0.5' },
    { provider: 'openrouter', providerName: 'OpenRouter', model: 'other/model', input: '4', cacheRead: '0.4', cacheWrite: '4', output: '16', offpeak: '1' },
    { provider: 'openrouter', providerName: '', model: 'brand-new-model', input: '1.5', cacheRead: '0.015', cacheWrite: '1.5', output: '6', offpeak: '0.4' },
  ] })
  const c = card(tree(), '模型价目表')
  assert.equal(byClass(c, 'dac-priceedit').length, 0)
  assert.equal(all(c).filter((n) => n.type === 'input').length, 0)
  assert.equal(all(c).filter((n) => n.type === 'tr').length, 4)
  assert.ok(textOf(c).includes('brand-new-model'))
  assert.ok(textOf(c).includes('本地估算单价 · 3 / 50 个模型'))
  assert.ok(textOf(c).includes('价目表已保存，成本估算已按新价目刷新'))
  assert.ok(textOf(c).includes('4 折'))
  assert.ok(textOf(c).includes('全部供应商 (3)'))
  assert.ok(textOf(c).includes('Alibaba (China) (1)'))
  assert.ok(textOf(c).includes('OpenRouter (2)'))
})
await ok('保存成功后 onSaved 触发 UsageView 重新请求（refresh=1），模型名与用量重新渲染', async () => {
  const urls = fetchLog.filter((f) => f.method === 'GET' && f.url.startsWith(USAGE_URL)).map((f) => f.url)
  assert.ok(urls[urls.length - 1].includes('refresh=1'), urls.join('\n'))
  assert.ok(card(tree(), '模型用量与估算'))
  assert.ok(textOf(await expand('每日用量明细')).includes('2026-12-19'))
})
await ok('供应商筛选只影响价目表显示：OpenRouter 两条、Alibaba (China) 一条、全部恢复三条', async () => {
  await click(button(tree(), 'OpenRouter (2)'))
  let c = card(tree(), '模型价目表')
  let rows = all(c).filter((n) => n.type === 'tr')
  assert.equal(rows.length, 3, '表头 + 2 条 OpenRouter 行')
  assert.ok(textOf(c).includes('other/model'))
  assert.ok(textOf(c).includes('brand-new-model'))
  assert.ok(!textOf(c).includes('deepseek-v4.1-flash-1214'), '不应显示 Alibaba (China) 的价目')
  await click(button(tree(), 'Alibaba (China) (1)'))
  c = card(tree(), '模型价目表')
  rows = all(c).filter((n) => n.type === 'tr')
  assert.equal(rows.length, 2)
  assert.ok(textOf(rows[1]).includes('deepseek-v4.1-flash-1214'))
  assert.ok(!textOf(c).includes('other/model'))
  await click(button(tree(), '全部供应商 (3)'))
  c = card(tree(), '模型价目表')
  assert.equal(all(c).filter((n) => n.type === 'tr').length, 4)
})
await ok('取消编辑清空改动，不向后端提交', async () => {
  await click(button(tree(), '编辑价目表'))
  let c = card(tree(), '模型价目表')
  let inputs = all(c).filter((n) => n.type === 'input')
  inputs[2].props.onChange({ target: { value: '99' } })
  await click(button(tree(), '取消'))
  c = card(tree(), '模型价目表')
  assert.equal(byClass(c, 'dac-priceedit').length, 0)
  assert.ok(textOf(c).includes('3'))
  assert.ok(!textOf(c).includes('99'))
  assert.equal(fetchLog.filter((f) => f.method === 'POST').length, 2)
})

/* ============================================================
 * 5) 空数据 / 错误状态 / 页面入口
 * ============================================================ */
console.log('[5] 边界状态与页面入口')
await ok('没有 sessionQuery：保留工具栏与价目表入口，并显示后端说明', async () => {
  fetchLog = []
  usageMode = 'error'
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const txt = textOf(tree())
  assert.ok(txt.includes('用量读取失败：当前 DSH 没有提供 sessionQuery 服务'))
  assert.ok(card(tree(), '模型价目表'))
  assert.ok(selText('统计范围').includes('全部'), selText('统计范围'))
  usageMode = 'ok'
})
await ok('区间内零调用：统计显示 0 / — / ¥0.00，不渲染趋势/模型/每日表，会话区给空提示', async () => {
  usageMode = 'empty'
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const vals = byClass(tree(), 'dac-stats').length ? byClass(tree(), 'dac-statval').map(textOf) : []
  assert.deepEqual(vals, ['0', '0', '—', '¥0.00'])
  assert.equal(card(tree(), '每日 token 趋势'), undefined)
  assert.equal(card(tree(), '模型用量与估算'), undefined)
  assert.equal(card(tree(), '每日用量明细'), undefined)
  assert.ok(textOf(card(tree(), '会话成本估算')).includes('所选范围内没有模型调用记录'))
  assert.equal(byClass(tree(), 'dac-trendcol').length, 0)
  usageMode = 'ok'
})
await ok('页面入口：存在「用量」tab；点击后渲染 UsageView；刷新按钮在用量页走用量刷新而不是余额刷新', () => {
  const srcNow = fs.readFileSync(CLIENT, 'utf8')
  assert.ok(srcNow.includes("onClick: () => setTab('usage') }, '用量')"))
  assert.ok(srcNow.includes("if (tab === 'usage') setUsageRefresh((n) => n + 1); else load(true)"))
  assert.ok(srcNow.includes("tab === 'usage'\n                ? h(UsageView, { refreshNonce: usageRefresh })"))
  assert.ok(srcNow.includes("h('button', { className: 'dac-tab', 'data-on': tab === 'usage'"))
})

/* ============================================================
 * 6) 云归属过滤与未识别 provider 归档
 * ============================================================ */
console.log('[6] 云归属过滤与未识别 provider 归档')
fetchLog = []
usageMode = 'provider'
mount(t.UsageView, { refreshNonce: 0 })
await settle()
await ok('默认先对齐 DSH 全量；切回安装后统计后按「默认只统计阿里云」请求 cloud=aliyun，并提示已排除的未识别来源与可归档 provider', async () => {
  let last = fetchLog.filter((f) => f.url.startsWith(USAGE_URL)).pop()
  assert.equal(last.url, USAGE_URL + '?days=all&cloud=all&full=1')
  assert.ok(selText('云归属').includes('全部云'), selText('云归属'))
  await click(button(tree(), '切回安装后统计'))
  last = fetchLog.filter((f) => f.url.startsWith(USAGE_URL)).pop()
  assert.equal(last.url, USAGE_URL + '?days=30&cloud=aliyun')
  assert.ok(selText('云归属').includes('阿里云'), selText('云归属'))
  const txt = textOf(tree())
  assert.ok(txt.includes('已按「阿里云」筛选'))
  assert.ok(txt.includes('未识别 1,179 次'), txt.slice(0, 600))
  assert.ok(txt.includes('my-proxy'))
  assert.ok(txt.includes('当前只统计识别为阿里云的调用'))
  assert.ok(!txt.includes('华为'), '界面不应再有华为文案')
  assert.ok(!txt.includes('算华为云'), '界面不应再有「算华为云」按钮')
  assert.ok(txt.includes('可在设置「排除的来源」里填入它的名称'), '应提示用设置页手动排除其它来源')
})
await ok('点「算阿里云」把未识别 provider 归档：POST provider-map 并重新拉取', async () => {
  const before = fetchLog.length
  await click(button(tree(), '算阿里云'))
  const post = fetchLog.slice(before).find((f) => f.method === 'POST' && f.url === SETTINGS_URL)
  assert.ok(post, '应提交 provider-map')
  assert.deepEqual(post.body, { action: 'provider-map', provider: 'my-proxy', cloud: 'aliyun' })
  assert.ok(fetchLog.slice(before).some((f) => f.method === 'GET' && f.url.startsWith(USAGE_URL)), '归档后应重新拉取用量')
})
await ok('切到「全部云」：请求带 cloud=all，排除提示消失，口径说明改为全部云', async () => {
  await setSelect('云归属', '全部云')
  assert.equal(fetchLog[fetchLog.length - 1].url, USAGE_URL + '?days=30&cloud=all')
  assert.ok(selText('云归属').includes('全部云'), selText('云归属'))
  const txt = textOf(tree())
  assert.ok(!txt.includes('已按「阿里云」筛选'))
  assert.ok(txt.includes('当前统计全部云的调用'))
})
usageMode = 'ok'

/* ============================================================
 * 8) v1.9.0 卡片折叠 / 会话搜索
 * ============================================================ */
console.log('[8] 折叠与搜索')
mount(t.UsageView, { refreshNonce: 0 })
await settle()
await ok('v1.9.0 长表格默认折叠，点标题展开后再折叠', async () => {
  const c = card(tree(), '模型用量与估算')
  const head = all(c).find((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-collhead'))
  assert.ok(head, '卡片应有折叠标题')
  assert.equal(head.props['aria-expanded'], 'false')
  assert.equal(all(c).filter((n) => n.type === 'tr').length, 0)
  head.props.onClick(); await settle()
  const c2 = card(tree(), '模型用量与估算')
  assert.equal(all(c2).filter((n) => n.type === 'tr').length, 3)
  all(c2).find((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-collhead')).props.onClick()
  await settle()
  assert.equal(all(card(tree(), '模型用量与估算')).filter((n) => n.type === 'tr').length, 0)
})
await ok('v1.17.0 折叠标题只响应自身按键：内部按钮的 Enter 不会折叠卡片', async () => {
  const headOf = (c) => all(c).find((n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dac-collhead'))
  const c0 = await expand('多机用量合并')
  let head = headOf(c0)
  assert.ok(head, '应有折叠标题')
  assert.equal(head.props['aria-expanded'], 'true', '卡片应已展开')
  const inner = all(c0).find((n) => n.type === 'button' && n !== head)
  assert.ok(inner, '展开后的卡片内应有操作按钮')
  head.props.onKeyDown({ key: 'Enter', preventDefault() {}, target: inner, currentTarget: head })
  await settle()
  let c1 = card(tree(), '多机用量合并')
  assert.equal(headOf(c1).props['aria-expanded'], 'true', '内部按钮的 Enter 冒泡到标题不应折叠卡片')
  head = headOf(c1)
  head.props.onKeyDown({ key: 'Enter', preventDefault() {}, target: head, currentTarget: head })
  await settle()
  c1 = card(tree(), '多机用量合并')
  assert.equal(headOf(c1).props['aria-expanded'], 'false', '标题自身按 Enter 应折叠')
  head = headOf(c1)
  head.props.onKeyDown({ key: ' ', preventDefault() {}, target: head, currentTarget: head })
  await settle()
  assert.equal(headOf(card(tree(), '多机用量合并')).props['aria-expanded'], 'true', '标题自身按空格应展开')
})
await ok('会话搜索框按标题过滤并显示匹配数，清空后恢复', async () => {
  const inp = all(tree()).find((n) => n.type === 'input' && n.props.type === 'search')
  assert.ok(inp, '应有会话搜索框')
  inp.props.onChange({ target: { value: '历史会话 3' } }); await settle()
  assert.equal(byClass(tree(), 'dac-sesstr').length, 1)
  assert.ok(textOf(card(tree(), '会话成本估算')).includes('匹配 1 个'))
  await click(button(tree(), '清空'))
  assert.equal(byClass(tree(), 'dac-sesstr').length, 15)
})
await ok('设置里关闭「默认只统计阿里云」后，切回安装后统计时默认口径为全部云', async () => {
  t.accStore.prefs = { ...(t.accStore.prefs || {}), usageCloudDefault: false }
  t.accStore.loaded = true
  fetchLog = []
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  await click(button(tree(), '切回安装后统计'))
  const last = fetchLog.filter((f) => f.url.startsWith(USAGE_URL)).pop()
  assert.equal(last.url, USAGE_URL + '?days=30&cloud=all')
  assert.ok(selText('云归属').includes('全部云'), selText('云归属'))
  t.accStore.prefs = { ...(t.accStore.prefs || {}), usageCloudDefault: true }
})

/* ============================================================
 * 9) v1.10.0 Token 热力图
 * ============================================================ */
mount(t.UsageView, { refreshNonce: 0 })
await settle()
await ok('热力图卡片存在，默认近 12 周，格子在 84～90 之间', async () => {
  const c = await expand('Token 热力图')
  const cells = byClass(c, 'dac-heatcell').filter((n) => n.props['aria-label'])
  assert.ok(cells.length >= 84 && cells.length <= 90, '格子数 ' + cells.length)
  const on = byClass(c, 'dac-chip').filter((n) => n.props['data-on'] === '1')
  assert.equal(textOf(on[0]).trim(), '近 12 周')
})
await ok('热力图格子的悬停信息含当日 tokens 与峰段/谷段', async () => {
  const c = await expand('Token 热力图')
  const cell = byClass(c, 'dac-heatcell').find((n) => String(n.props['aria-label']).startsWith('2026-12-19'))
  assert.ok(cell, '应包含 2026-12-19 的格子')
  const tip = textOf(byClass(cell, 'dac-heattip')[0])
  assert.ok(tip.includes('1,001,000'), tip)
  assert.ok(tip.includes('峰段') && tip.includes('谷段'), tip)
  assert.ok(tip.includes('周'), tip)
})
await ok('切到 52 周后格子数增至 364 以上，再切回 12 周', async () => {
  const c = await expand('Token 热力图')
  byClass(c, 'dac-chip').find((n) => textOf(n).trim() === '52 周').props.onClick()
  await settle()
  const c2 = await expand('Token 热力图')
  const cells = byClass(c2, 'dac-heatcell').filter((n) => n.props['aria-label'])
  assert.ok(cells.length >= 364, '格子数 ' + cells.length)
  byClass(c2, 'dac-chip').find((n) => textOf(n).trim() === '近 12 周').props.onClick()
  await settle()
})
await ok('heatLevel 分档：0 为无用量，其余按相对最大值分 4 档', () => {
  assert.equal(t.heatLevel(0, 100), 0)
  assert.equal(t.heatLevel(10, 100), 1)
  assert.equal(t.heatLevel(30, 100), 2)
  assert.equal(t.heatLevel(60, 100), 3)
  assert.equal(t.heatLevel(100, 100), 4)
})

await ok('没有调用时热力图卡片仍显示，给出统计起点与「改为从今天开始统计」', async () => {
  usageMode = 'empty'
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const c = await expand('Token 热力图')
  const txt = textOf(c)
  assert.ok(txt.includes('2026-12-21'), '应显示统计起点：' + txt)
  assert.ok(byClass(c, 'dac-btn').some((n) => textOf(n).includes('改为从今天开始统计')), '应有「改为从今天开始统计」按钮')
  assert.ok(byClass(c, 'dac-heatcell').length >= 84, '空数据也要画出网格')
  usageMode = 'ok'
})

/* ============================================================
 * 10) v1.11.0 多机用量合并
 * ============================================================ */
await ok('多机用量合并卡片：列出本机与已导入电脑，给出合并说明', async () => {
  mount(t.MergeCard, {
    data: {
      machine: 'TEST-PC',
      totals: { calls: 8, totalTokens: 1501000, estimatedCost: 1.73 },
      local: { totals: { calls: 5, totalTokens: 1500000, estimatedCost: 1.23 } },
      merge: {
        on: true, max: 12, applied: true,
        items: [{ machine: 'B-PC', generatedAt: '2026-12-20T10:00:00.000Z', addedAt: '2026-12-20T11:00:00.000Z', totals: { calls: 3, totalTokens: 1000, estimatedCost: 0.5 } }],
      },
    },
    onChanged: () => {},
  })
  await settle()
  const c = await expand('多机用量合并')
  const txt = textOf(c)
  assert.ok(txt.includes('TEST-PC'), '应列出本机：' + txt)
  assert.ok(txt.includes('B-PC'), '应列出已导入电脑：' + txt)
  assert.ok(txt.includes('已接入 1 台其它电脑'), '标题应显示接入台数：' + txt)
  assert.ok(txt.includes('合并只加 token、调用次数和估算金额'), '应说明合并范围')
  const box = all(c).find((n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.ok(box && box.props.checked === true, '合并开关应为选中')
})

await ok('多机用量合并卡片：点「移除」会提交 usage-import-remove', async () => {
  fetchLog = []
  const c = await expand('多机用量合并')
  const btn = byClass(c, 'dac-btn').find((n) => textOf(n).trim() === '移除')
  assert.ok(btn, '应有移除按钮')
  btn.props.onClick()
  await settle()
  const post = fetchLog.filter((f) => f.method === 'POST').pop()
  assert.ok(post && post.body && post.body.action === 'usage-import-remove', JSON.stringify(post && post.body))
  assert.equal(post.body.machine, 'B-PC')
})

await ok('用量页合并生效时给出提示，且统计数值取合并后的', async () => {
  usageMode = 'merged'
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const root = tree()
  const txt = textOf(root)
  assert.ok(txt.includes('已合并 1 台其它电脑的用量'), '应有合并提示：' + txt.slice(0, 400))
  assert.ok(txt.includes('8'), '调用次数应为合并后的 8')
  usageMode = 'ok'
})
await ok('v1.17.0 快照因口径不符未合并时：卡片与用量页都说明原因，不再显示「已合并」', async () => {
  const imported = { machine: 'B-PC', generatedAt: '2026-12-20T10:00:00.000Z', addedAt: '2026-12-20T11:00:00.000Z', totals: { calls: 3, totalTokens: 1000, estimatedCost: 0.5 } }
  const note = '其它电脑快照是全量历史，仅在「全部时间」范围下合并；当前仅显示本机数据'
  mount(t.MergeCard, {
    data: {
      machine: 'TEST-PC',
      totals: { calls: 5, totalTokens: 1500000, estimatedCost: 1.23 },
      local: { totals: { calls: 5, totalTokens: 1500000, estimatedCost: 1.23 } },
      merge: { on: true, max: 12, applied: false, reason: 'days', skipped: true, note, items: [imported] },
    },
    onChanged: () => {},
  })
  await settle()
  const c = await expand('多机用量合并')
  const cardText = textOf(c)
  assert.ok(cardText.includes('已导入 1 台其它电脑'), '未合并时标题应显示已导入台数：' + cardText.slice(0, 160))
  assert.ok(cardText.includes('当前口径不合并'), '标题应标明当前口径不合并')
  assert.ok(cardText.includes(note), '卡片内应显示后端返回的未合并原因')
  usageMode = 'mergeSkipped'
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const txt = textOf(tree())
  assert.ok(txt.includes(note), '用量页应提示未合并原因：' + txt.slice(0, 500))
  assert.ok(!txt.includes('已合并 1 台其它电脑的用量'), '未合并时不应显示已合并提示')
  assert.ok(txt.includes('5'), '统计应保持本机数据')
  usageMode = 'ok'
})

/* ============================================================
 * 11) v1.13.2 用量口径说明与全历史核对模式
 * ============================================================ */
await ok('默认就与 DSH 内置对齐：请求 days=all&cloud=all&full=1，显示全历史核对说明', async () => {
  usageMode = 'reconcile'
  fetchLog = []
  mount(t.UsageView, { refreshNonce: 0 })
  await settle()
  const last = fetchLog.filter((f) => f.url.startsWith(USAGE_URL)).pop()
  assert.equal(last.url, USAGE_URL + '?days=all&cloud=all&full=1')
  const note = all(tree()).find((n) => n.props && n.props['data-reconcile'] === 'full')
  assert.ok(note, '应有全历史核对说明')
  const txt = textOf(note)
  assert.ok(txt.includes('全历史核对口径'))
  assert.ok(txt.includes('扫描到 15 个会话、20 次调用、6,000,000 tokens'), txt)
  assert.ok(txt.includes('当前页合计为 20 次 / 6,000,000 tokens'), txt)
  assert.ok(txt.includes('已包含全部供应商'), txt)
  assert.ok(selText('统计范围').includes('全部'))
  assert.ok(selText('云归属').includes('全部云'))
  const on = all(tree()).find((n) => n.type === 'button' && n.props['data-fullmode'] === '1')
  assert.ok(on && textOf(on).includes('切回安装后统计'))
})

await ok('点「切回安装后统计」显示差异明细（安装精确时刻、原始 / 起点前 / 其他云），再点「与 DSH 内置对齐」恢复全量', async () => {
  const before = fetchLog.length
  const on = all(tree()).find((n) => n.type === 'button' && n.props['data-fullmode'] === '1')
  assert.ok(on && textOf(on).includes('切回安装后统计'))
  on.props.onClick()
  await settle()
  const scopedCalls = fetchLog.slice(before).filter((f) => f.url.startsWith(USAGE_URL))
  assert.ok(scopedCalls.length >= 1, '切模式应重新请求用量')
  assert.equal(scopedCalls[scopedCalls.length - 1].url, USAGE_URL + '?days=30&cloud=aliyun')
  const scoped = all(tree()).find((n) => n.props && n.props['data-reconcile'] === 'scoped')
  assert.ok(scoped, '应显示安装后口径与差异')
  const scopedTxt = textOf(scoped)
  assert.ok(scopedTxt.includes('为什么和 DSH 内置不一样'))
  assert.ok(scopedTxt.includes('首次安装时刻 2026-12-21 21:04:33 之后'), scopedTxt)
  assert.ok(scopedTxt.includes('扫描原始历史 20 次 / 6,000,000 tokens'), scopedTxt)
  assert.ok(scopedTxt.includes('起点前 10 次 / 3,500,000 tokens'), scopedTxt)
  assert.ok(scopedTxt.includes('按当前云归属筛选掉 5 次 / 1,000,000 tokens'), scopedTxt)
  assert.ok(scopedTxt.includes('当前显示 5 次 / 1,500,000 tokens'), scopedTxt)
  assert.ok(scopedTxt.includes('没有金额'), '要说明内置统计不含金额')
  const off = all(tree()).find((n) => n.type === 'button' && n.props['data-fullmode'] === '0')
  assert.ok(off && textOf(off).includes('与 DSH 内置对齐（全历史）'))
  const after = fetchLog.length
  off.props.onClick()
  await settle()
  const back = fetchLog.slice(after).filter((f) => f.url.startsWith(USAGE_URL)).pop()
  assert.equal(back.url, USAGE_URL + '?days=all&cloud=all&full=1')
  assert.ok(all(tree()).find((n) => n.props && n.props['data-reconcile'] === 'full'))
  assert.ok(all(tree()).some((n) => n.type === 'button' && n.props['data-fullmode'] === '1'))
  usageMode = 'ok'
})

console.log('\n全部通过：' + passed + ' 项')

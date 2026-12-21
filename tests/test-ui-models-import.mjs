/**
 * v1.13.0「从 models.dev 导入」弹窗无头测试：
 * 拉目录 → 自动推荐同一提供商 → 选模型（受 50 行价目表上限约束）→ 汇率预览 → 合并草稿回调。
 * 运行：node tests/test-ui-models-import.mjs
 */
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import path from 'node:path'
import { normalizeModelsDev } from '../lib/models-dev.js'

const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'client.js'), 'utf8')
let def = null
const calls = []
let responder = async () => ({ ok: true, catalog: defaultCatalog(), fromCache: false, stale: false })
const sandbox = {
  window: { __ModuleLoader__: { load(m) { def = m } }, confirm: () => true },
  document: { addEventListener() {}, removeEventListener() {} },
  console, setTimeout, clearTimeout, Date, Math, JSON, Intl,
  fetch: async (url, opts) => {
    calls.push({ url, opts })
    const out = await responder(url, opts)
    if (out instanceof Error) throw out
    return { ok: true, json: async () => out }
  },
}
sandbox.window.document = sandbox.document
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(src, sandbox)

/* ---------------- 极简 hooks 运行时（支持 useEffect/依赖/重渲染） ---------------- */
const rt = { hooks: [], cursor: 0, effectCursor: 0, effects: [], dirty: false, rendering: false, tree: null, root: null, props: null }
let currentTree = null
function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props || {}))
  const p = { ...node.props }
  if (p.children !== undefined) p.children = expand(p.children)
  return { type: node.type, props: p }
}
function pump() {
  let guard = 0
  while (rt.dirty && guard++ < 30) {
    rt.dirty = false
    rt.cursor = 0
    rt.effectCursor = 0
    rt.rendering = true
    try {
      currentTree = expand(ReactStub.createElement(rt.root, rt.props || {}))
      rt.tree = currentTree
    } finally { rt.rendering = false }
    // 本次渲染声明的 effect 与上一轮比较
    for (let i = 0; i < rt.pendingEffects.length; i++) {
      const next = rt.pendingEffects[i]
      const prev = rt.effects[i]
      if (prev && prev.deps && next.deps && prev.deps.length === next.deps.length && prev.deps.every((d, j) => Object.is(d, next.deps[j]))) continue
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const entry = { deps: next.deps, cleanup: null }
      rt.effects[i] = entry
      const cleanup = next.fn()
      entry.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
    rt.effects.length = rt.pendingEffects.length
    rt.pendingEffects = []
  }
  if (guard >= 30) throw new Error('渲染循环不收敛')
  return currentTree
}
const ReactStub = {
  createElement(type, props, ...children) {
    const p = props ? { ...props } : {}
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { type, props: p }
  },
  useState(init) {
    const i = rt.cursor++
    if (!(i in rt.hooks)) rt.hooks[i] = { v: typeof init === 'function' ? init() : init }
    const slot = rt.hooks[i]
    return [slot.v, (v) => { slot.v = typeof v === 'function' ? v(slot.v) : v; rt.dirty = true }]
  },
  useEffect(fn, deps) {
    rt.pendingEffects.push({ fn, deps })
  },
}
const mod = def.factory((name) => (name === 'react' ? ReactStub : null))
rt.pendingEffects = []
function mount(comp, props) {
  rt.hooks = []; rt.effects = []; rt.pendingEffects = []; rt.cursor = 0; rt.effectCursor = 0; rt.tree = null; rt.root = comp; rt.props = props; rt.dirty = true
  return pump()
}
const settle = async (n = 40) => { for (let i = 0; i < n; i++) { await Promise.resolve(); pump() } return pump() }
const rerender = () => { rt.dirty = true; return pump() }

const isEl = (n) => n && typeof n === 'object' && !Array.isArray(n)
function walk(node, fn) {
  if (node == null || node === false || node === true) return
  if (Array.isArray(node)) { for (const c of node) walk(c, fn); return }
  if (isEl(node)) { fn(node); if (node.props) walk(node.props.children, fn) }
}
const all = (root) => { const out = []; walk(root, (n) => out.push(n)); return out }
const textOf = (node) => {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isEl(node)) return textOf(node.props && node.props.children)
  return ''
}
const byClass = (root, cls) => all(root).filter((n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls))
const button = (root, label) => all(root).find((n) => n.type === 'button' && textOf(n.props.children).trim() === label)
let passed = 0
const ok = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name) }

/* ---------------- 测试目录（来自 lib 的真实规范化逻辑） ---------------- */
function defaultCatalog() {
  const models = {}
  // 两个与本地同名的模型 + 53 个新模型，共 55 个。故意让官方 deepseek 也有同名模型，验证默认仍推荐 alibaba-cn。
  const add = (id, input, output, cr, cw) => { models[id] = { id, name: 'Model ' + id, cost: { input, output, cache_read: cr, cache_write: cw } } }
  add('deepseek-v4.1-flash-1214', 0.3, 1.2, 0.03, 0.3)
  add('deepseek-v4.1-flash-1017', 0.074, 0.296, 0.0074, 0.074)
  for (let i = 1; i <= 53; i++) add('ali-model-' + String(i).padStart(3, '0'), 0.1 * i, 0.4 * i, 0.01 * i, undefined)
  return normalizeModelsDev({
    'alibaba-cn': { id: 'alibaba-cn', name: 'Alibaba (China)', doc: 'https://help.aliyun.com', models },
    'deepseek': { id: 'deepseek', name: 'DeepSeek', models: {
      'deepseek-v4.1-flash-1214': { id: 'deepseek-v4.1-flash-1214', name: 'DS 1214', cost: { input: 9, output: 9 } },
      'deepseek-v4.1-flash-1017': { id: 'deepseek-v4.1-flash-1017', name: 'DS 1017', cost: { input: 9, output: 9 } },
    } },
    'alpha': { id: 'alpha', name: 'Alpha AI', models: {
      'deepseek-v4.1-flash-1214': { id: 'deepseek-v4.1-flash-1214', cost: { input: 0.01, output: 0.02 } },
    } },
  }, '2026-12-21T12:00:00.000Z')
}
const localModels = [
  { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1214', input: '2', cacheRead: '0.2', cacheWrite: '2', output: '8', offpeak: '0.5' },
  { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1017', input: '0.5', cacheRead: '0.05', cacheWrite: '0.5', output: '2', offpeak: '0.5' },
  { model: 'my-custom-local', input: '1.23', cacheRead: '', cacheWrite: '', output: '4.56', offpeak: '1' },
]
const localSnapshot = JSON.stringify(localModels)
const M = mod.__test.ModelsDevImportModal
assert.ok(M, 'client 应导出 ModelsDevImportModal 供测试')

console.log('[1] 加载目录与默认选中')
let applied = null
let closed = 0
mount(M, { localModels, onClose: () => { closed++ }, onApply: (merged, count, rate) => { applied = { merged, count, rate } } })
await ok('首次渲染处于加载态，发出一次 GET models-dev.json', async () => {
  assert.ok(textOf(rt.tree).includes('正在从 models.dev 读取目录'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/dsh-aliyun-credit/models-dev.json')
  assert.equal(calls[0].opts.cache, 'no-store')
})
await settle()
await ok('加载完成：默认推荐 alibaba-cn（本地同名命中优先于 deepseek / 低价第三方）', async () => {
  const sel = all(rt.tree).find((n) => n.type === 'select')
  assert.ok(sel, '应有提供商下拉框')
  assert.equal(sel.props.value, 'alibaba-cn')
  assert.equal(sel.props.children.length, 3)
  const txt = textOf(rt.tree)
  assert.ok(txt.includes('Alibaba (China)（55）· alibaba-cn'))
  assert.ok(txt.includes('已选 49 / 55 个模型'), '本地已有 3 行 → 空位 47 个，加上 2 个已有的同名模型，默认应选 49 个')
  assert.ok(txt.includes('本地价目表还有 47 个空位'))
  assert.ok(txt.includes('同供应商的同名模型会更新单价但保留你原来的闲时折扣'))
  assert.ok(txt.includes('新模型默认闲时折扣：阿里云百炼（alibaba-cn / alibaba）5 折，其他供应商 10 折'))
})
const rowOf = (id) => {
  const row = all(rt.tree).find((n) => n.type === 'tr' && textOf(n).includes(id))
  assert.ok(row, '应找到模型行 ' + id)
  return row
}
const checkboxOf = (id) => all(rowOf(id)).find((n) => n.type === 'input' && n.props.type === 'checkbox')
await ok('表格展示 USD 原价与人民币折算预览；已有模型带徽章，新模型显示 1 个输入/输出折合价', async () => {
  const txt = textOf(rt.tree)
  assert.ok(txt.includes('Model deepseek-v4.1-flash-1214'))
  assert.ok(txt.includes('$0.3') && txt.includes('$0.03') && txt.includes('$1.2'))
  // 输入 0.3 USD × 7.2 = 2.16；输出 1.2 × 7.2 = 8.64
  assert.ok(txt.includes('¥2.16 / ¥8.64'))
  assert.ok(txt.includes('本供应商已有'))
  assert.ok(txt.includes('提供商文档：https://help.aliyun.com'))
})
await ok('默认勾选：2 个已有同名模型去掉 ✓ 后仍可选（不占空位），其余只补前 47 个新模型', async () => {
  assert.equal(checkboxOf('deepseek-v4.1-flash-1214').props.checked, true)
  assert.equal(checkboxOf('deepseek-v4.1-flash-1017').props.checked, true)
  // 排好序后的模型：ali-model-001… 在前，deepseek… 在后。前 47 个新模型应为 ali-model-001..047。
  assert.equal(checkboxOf('ali-model-001').props.checked, true)
  assert.equal(checkboxOf('ali-model-047').props.checked, true)
  assert.equal(checkboxOf('ali-model-048').props.checked, false)
  assert.equal(checkboxOf('ali-model-048').props.disabled, true, '第 48 个新模型超出空位应禁用')
  assert.equal(checkboxOf('deepseek-v4.1-flash-1214').props.disabled, false, '已有模型即使超出空位也可勾选')
  const checkedCount = all(rt.tree).filter((n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked).length
  assert.equal(checkedCount, 49)
})
await ok('被禁用的第 48 个新模型点 onChange 也不会被选中', async () => {
  checkboxOf('ali-model-048').props.onChange()
  rerender()
  assert.equal(checkboxOf('ali-model-048').props.checked, false)
  const checkedCount = all(rt.tree).filter((n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked).length
  assert.equal(checkedCount, 49)
})

console.log('[2] 选择交互 / 搜索 / 汇率')
await ok('取消勾选一个新模型腾出空位后，下一个原本禁用的模型变为可勾选', async () => {
  checkboxOf('ali-model-001').props.onChange()
  rerender()
  assert.equal(checkboxOf('ali-model-001').props.checked, false)
  assert.equal(checkboxOf('ali-model-048').props.disabled, false)
  assert.ok(textOf(rt.tree).includes('已选 48 / 55 个模型'))
  checkboxOf('ali-model-048').props.onChange()
  rerender()
  assert.equal(checkboxOf('ali-model-048').props.checked, true)
  assert.equal(checkboxOf('ali-model-049').props.disabled, true)
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
})
await ok('清空后已选 0、填入按钮禁用；再点「尽量全选」恢复 2 个已有 + 47 个新模型', async () => {
  button(rt.tree, '清空').props.onClick()
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 0 / 55 个模型'))
  assert.equal(button(rt.tree, '填入价目表').props.disabled, true)
  button(rt.tree, '尽量全选').props.onClick()
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
  assert.equal(checkboxOf('deepseek-v4.1-flash-1214').props.checked, true)
  assert.equal(checkboxOf('ali-model-047').props.checked, true)
  assert.equal(checkboxOf('ali-model-048').props.checked, false)
  assert.equal(button(rt.tree, '填入价目表').props.disabled, false)
})
await ok('搜索按模型 ID 或名称过滤（大小写不敏感），不影响已选集合', async () => {
  const input = all(rt.tree).find((n) => n.type === 'input' && n.props.placeholder === '搜索模型 ID 或名称')
  input.props.onChange({ target: { value: 'FLASH-1214' } })
  rerender()
  const rows = all(rt.tree).filter((n) => n.type === 'tr' && all(n).some((c) => c.type === 'input' && c.props.type === 'checkbox'))
  assert.equal(rows.length, 1)
  assert.ok(textOf(rows[0]).includes('deepseek-v4.1-flash-1214'))
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
  all(rt.tree).find((n) => n.type === 'input' && n.props.placeholder === '搜索模型 ID 或名称').props.onChange({ target: { value: '' } })
  rerender()
})
await ok('汇率可改：改成 7 后预览同步变为 ¥2.1 / ¥8.4', async () => {
  const rate = all(rt.tree).find((n) => n.type === 'input' && n.props.type === 'number')
  assert.equal(rate.props.value, '7.2')
  rate.props.onChange({ target: { value: '7' } })
  rerender()
  assert.ok(textOf(rt.tree).includes('¥2.1 / ¥8.4'))
  const allRate = all(rt.tree).find((n) => n.type === 'input' && n.props.type === 'number')
  allRate.props.onChange({ target: { value: '7.2' } })
  rerender()
})
await ok('非法汇率（0/空/负数）时填入按钮禁用', async () => {
  for (const bad of ['', '0', '-1', 'abc']) {
    all(rt.tree).find((n) => n.type === 'input' && n.props.type === 'number').props.onChange({ target: { value: bad } })
    rerender()
    assert.equal(button(rt.tree, '填入价目表').props.disabled, true, '汇率=' + bad)
  }
  all(rt.tree).find((n) => n.type === 'input' && n.props.type === 'number').props.onChange({ target: { value: '7.2' } })
  rerender()
  assert.equal(button(rt.tree, '填入价目表').props.disabled, false)
})

console.log('[3] 并入草稿（不保存、不改入参）')
await ok('点「填入价目表」回调合并结果：同名覆盖、保留 offpeak 与原大小写；新模型补 1；未选的与本地独有行保留', async () => {
  applied = null
  button(rt.tree, '填入价目表').props.onClick()
  rerender()
  assert.ok(applied, '应调用 onApply')
  assert.equal(applied.count, 49)
  assert.equal(applied.rate, 7.2)
  assert.equal(applied.merged.length, 50, '原有 3 行（其中 2 行同供应商同名被覆盖）+ 47 个新模型')
  const m1214 = applied.merged.find((m) => m.model === 'deepseek-v4.1-flash-1214')
  assert.equal(m1214.provider, 'alibaba-cn')
  assert.equal(m1214.providerName, 'Alibaba (China)')
  assert.equal(m1214.input, '2.16')
  assert.equal(m1214.cacheRead, '0.216')
  assert.equal(m1214.cacheWrite, '2.16')
  assert.equal(m1214.output, '8.64')
  assert.equal(m1214.offpeak, '0.5', '已有行应保留用户原来的闲时折扣')
  const m1017 = applied.merged.find((m) => m.model === 'deepseek-v4.1-flash-1017')
  assert.equal(m1017.input, String(Math.round(0.074 * 7.2 * 1e6) / 1e6))
  assert.equal(m1017.offpeak, '0.5')
  const n1 = applied.merged.find((m) => m.model === 'ali-model-001')
  assert.ok(n1, '新模型应加入')
  assert.equal(n1.input, '0.72')
  assert.equal(n1.cacheRead, '0.072')
  assert.equal(n1.cacheWrite, '0.72', 'models.dev 缺少 cache_write 时由 lib 按 input 占位')
  assert.equal(n1.output, '2.88')
  assert.equal(n1.offpeak, '0.5', '阿里云百炼的新模型默认闲时 5 折')
  assert.equal(n1.provider, 'alibaba-cn')
  assert.equal(n1.providerName, 'Alibaba (China)')
  assert.ok(applied.merged.find((m) => m.model === 'my-custom-local'), '本地独有模型必须保留')
  assert.ok(!applied.merged.some((m) => m.model === 'ali-model-049'), '未选中的新模型不应加入')
  assert.deepEqual(applied.merged.map((m) => m.model).slice(0, 3), ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017', 'my-custom-local'], '已有行顺序不变，新行追加在后')
  assert.equal(JSON.stringify(localModels), localSnapshot, '弹窗不得直接修改父组件传入的数组/对象')
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
})
await ok('不同供应商同名模型互不覆盖：Alpha 的新行保留 alibaba-cn 老行，且非百炼默认 10 折', async () => {
  let alphaApplied = null
  mount(M, { localModels, onClose: () => { closed += 1 }, onApply: (merged, count, rate) => { alphaApplied = { merged, count, rate } } })
  await settle()
  all(rt.tree).find((n) => n.type === 'select').props.onChange({ target: { value: 'alpha' } })
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 1 / 1 个模型'), 'alpha 没有本地同供应商价目，唯一模型应作为新行')
  assert.equal(all(rt.tree).filter((n) => n.props && n.props.className === 'dac-badge' && textOf(n.props.children) === '本供应商已有').length, 0, '本地同名但属于 alibaba-cn，不应标为 alpha 已有')
  button(rt.tree, '填入价目表').props.onClick()
  rerender()
  assert.ok(alphaApplied)
  assert.equal(alphaApplied.merged.length, 4, '原有 3 行 + alpha 的 1 条新价目')
  const alphaRow = alphaApplied.merged.find((m) => m.provider === 'alpha' && m.model === 'deepseek-v4.1-flash-1214')
  assert.ok(alphaRow, '应为 alpha 新增同名模型行')
  assert.equal(alphaRow.providerName, 'Alpha AI')
  assert.equal(alphaRow.offpeak, '1', '非阿里云百炼的新模型默认 10 折')
  assert.equal(alphaRow.input, '0.072')
  assert.equal(alphaRow.output, '0.144')
  const old = alphaApplied.merged.find((m) => m.provider === 'alibaba-cn' && m.model === 'deepseek-v4.1-flash-1214')
  assert.equal(old.input, '2', 'alibaba-cn 的原价目不得被 alpha 覆盖')
  assert.equal(old.offpeak, '0.5')
  assert.equal(JSON.stringify(localModels), localSnapshot, '两个供应商合并后仍不得修改入参')
})
await ok('取消按钮调用 onClose；弹窗不自行保存或发起任何写请求', async () => {
  closed = 0
  button(rt.tree, '取消').props.onClick()
  assert.equal(closed, 1)
  assert.equal(calls.every((c) => c.url.startsWith('/dsh-aliyun-credit/models-dev.json')), true)
})

console.log('[4] 切换提供商 / 刷新 / 错误 / 旧缓存提示')
await ok('切换提供商后重置勾选为该提供商同名模型 + 空位；切回官方仍正确', async () => {
  applied = null
  mount(M, { localModels, onClose: () => {}, onApply: () => {} })
  await settle()
  const sel = all(rt.tree).find((n) => n.type === 'select')
  sel.props.onChange({ target: { value: 'deepseek' } })
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 2 / 2 个模型'))
  assert.equal(checkboxOf('deepseek-v4.1-flash-1214').props.checked, true)
  const rateCell = rowOf('deepseek-v4.1-flash-1214')
  assert.ok(textOf(rateCell).includes('$9'), '价格应来自新提供商 deepseek')
  all(rt.tree).find((n) => n.type === 'select').props.onChange({ target: { value: 'alpha' } })
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 1 / 1 个模型'))
  all(rt.tree).find((n) => n.type === 'select').props.onChange({ target: { value: 'alibaba-cn' } })
  rerender()
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
})
await ok('点「刷新目录」会带 force=1 重新请求，期间按钮显示读取中', async () => {
  calls.length = 0
  let resolveSecond
  responder = () => new Promise((resolve) => { resolveSecond = resolve })
  button(rt.tree, '刷新目录').props.onClick()
  rerender()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/dsh-aliyun-credit/models-dev.json?force=1')
  assert.ok(button(rt.tree, '读取中…'), '加载中应显示读取中')
  resolveSecond({ ok: true, catalog: defaultCatalog(), fromCache: false, stale: false })
  await settle()
  assert.ok(button(rt.tree, '刷新目录'), '加载完成后恢复按钮文字')
  assert.ok(textOf(rt.tree).includes('已选 49 / 55 个模型'))
})
await ok('旧缓存降级提示：显示 warning 但目录仍可用', async () => {
  responder = async () => ({ ok: true, catalog: defaultCatalog(), fromCache: true, stale: true, warning: '刷新 models.dev 失败，暂用本机旧缓存：HTTP 503' })
  mount(M, { localModels, onClose: () => {}, onApply: () => {} })
  await settle()
  assert.ok(textOf(rt.tree).includes('⚠ 刷新 models.dev 失败，暂用本机旧缓存：HTTP 503'))
  assert.ok(all(rt.tree).some((n) => n.type === 'select'), '仍可继续选择')
  assert.ok(textOf(rt.tree).includes('当前使用本机缓存（2026-12-21 12:00:00）'))
})
await ok('获取失败：显示错误与「重试」，点重试重新请求并可恢复', async () => {
  responder = async () => ({ ok: false, error: '访问 models.dev 失败：HTTP 503' })
  mount(M, { localModels, onClose: () => {}, onApply: () => {} })
  await settle()
  assert.ok(textOf(rt.tree).includes('获取 models.dev 失败：访问 models.dev 失败：HTTP 503'))
  assert.equal(all(rt.tree).some((n) => n.type === 'select'), false)
  assert.equal(button(rt.tree, '填入价目表').props.disabled, true)
  calls.length = 0
  responder = async () => ({ ok: true, catalog: defaultCatalog(), fromCache: false, stale: false })
  button(rt.tree, '重试').props.onClick()
  rerender()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.endsWith('models-dev.json?force=1'), '重试应绕过缓存 force=1')
  await settle()
  assert.ok(all(rt.tree).some((n) => n.type === 'select'))
  assert.ok(!textOf(rt.tree).includes('获取 models.dev 失败'))
})

console.log('\n全部通过：' + passed + ' 项')

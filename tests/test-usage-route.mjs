/**
 * usage 路由的离线集成测试：驱动 index.js 的 /usage.json，验证
 *   1) 每日本地汇总 + 账单缓存合并
 *   2) 快照落盘、会话被删后历史不缩水（fromSnapshot）
 *   3) 会话 byCloud 云拆分、cloud=all / aliyun 口径
 * 用法：node D:\aliyun\tools\test-usage-route.mjs
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dac-usage-'))
delete process.env.ALIYUN_BILLING_AK
delete process.env.ALIYUN_BILLING_SK
const HOME = process.env.DSH_HOME
/* 离线保护：本测试不访问任何真实阿里云接口，外部请求一律直接失败。 */
globalThis.fetch = async () => { throw new Error('offline test: network disabled') }

const results = []
function check(name, ok, extra) {
  results.push({ name, ok: !!ok })
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (!ok && extra ? ' -> ' + extra : ''))
}

/* 账号 + 凭据（假值，账单走缓存不会真的请求） */
writeFileSync(join(HOME, '.dsh-aliyun-credit-accounts.json'), JSON.stringify({
  version: 1,
  activeId: 'default',
  accounts: [{ id: 'default', label: '测试账号', akRef: 'T_AK', skRef: 'T_SK', accountId: '9999' }],
  prefs: {},
  installedAt: Date.parse('2026-12-01T10:00:00+08:00'),
}), 'utf8')

/* 预置 12-19 的账单缓存（final=true，不会触发网络） */
writeFileSync(join(HOME, '.dsh-aliyun-credit-bill-daily.json'), JSON.stringify({
  v: 1,
  updatedAt: null,
  days: { '9999|2026-12-19': { date: '2026-12-19', accountId: '9999', tokens: 10000000, gross: 2.5, cash: 2.5, coupon: 0, final: true, fetchedAt: null } },
}), 'utf8')

const values = new Map([['T_AK', 'ak-for-test'], ['T_SK', 'sk-for-test']])
const credentials = {
  async resolve(ref) { return values.has(ref) ? { value: values.get(ref) } : null },
  async set() {},
}
const routes = new Map()
const webServer = {
  register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) },
}

const t18 = Date.parse('2026-12-18T12:00:00+08:00')
const t19 = Date.parse('2026-12-19T20:00:00+08:00')

function mkSession(id, title, calls) {
  return {
    session: { id, title, cwd: 'D:\\aliyun', createdAt: t18, origin: 'user', delegationDepth: 0 },
    events: calls.map((c, i) => ({
      type: 'assistant/message',
      seq: i + 1,
      time: c.time,
      data: { usage: { inputTokens: c.input, cacheReadTokens: c.cacheRead, outputTokens: c.output, cacheWriteTokens: 0, reasoningTokens: 0 }, message: { source: { provider: c.provider, model: c.model } } },
    })),
  }
}

let sessions = [
  mkSession('s1', '阿里云会话', [
    { time: t18, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 100000, cacheRead: 400000, output: 50000 },
    { time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 200000, cacheRead: 800000, output: 100000, provider2: '' },
  ]),
  mkSession('s2', '混合云会话', [
    { time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 10000, cacheRead: 90000, output: 1000 },
    { time: t19, provider: 'huawei', model: 'deepseek-v4.1-flash-1017', input: 300000, cacheRead: 700000, output: 20000 },
  ]),
]

const sessionQuery = {
  async listSessions() { return sessions.map((s) => ({ header: s.session })) },
  async readSession(id) { return sessions.find((s) => s.session.id === id) },
}

const ctx = {
  credentials,
  webServer,
  sessionQuery,
  get(name) { return name === 'credentials' ? credentials : name === 'sessionQuery' ? sessionQuery : null },
  effect() { return () => {} },
}

const mod = await import('../index.js')
const cleanup = mod.apply({ inject: (names, fn) => { fn(ctx); return { dispose() {} } }, get: ctx.get }, {})

function call(path, { method = 'GET', body = null, headers = {} } = {}) {
  const handler = routes.get(path.split('?')[0])
  if (!handler) throw new Error('route not registered: ' + path)
  return new Promise((resolve, reject) => {
    const chunks = []
    const req = {
      method,
      url: path,
      headers: {
        host: '127.0.0.1:56688',
        origin: 'http://127.0.0.1:56688',
        'content-type': 'application/json',
        ...headers,
      },
      on(ev, fn) {
        if (ev === 'data' && body !== null) { const b = Buffer.from(JSON.stringify(body)); setTimeout(() => fn(b), 0) }
        else if (ev === 'end') setTimeout(fn, 1)
        else if (ev === 'error') { /* noop */ }
      },
    }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      writeHead(code, h) { this.statusCode = code; Object.assign(this.headers, h || {}) },
      write(s) { chunks.push(Buffer.from(s)) },
      end(s) { if (s) chunks.push(Buffer.from(s)); resolve({ status: this.statusCode || 200, body: Buffer.concat(chunks).toString('utf8') }) },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}
const json = async (p) => JSON.parse((await call(p)).body)

console.log('[1] /usage.json 首次加载：阿里云口径 + 账单缓存合并 + 快照落盘')
let u = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun')
check('ok=true', u.ok === true, JSON.stringify(u).slice(0, 200))
check('scannedAt 存在', !!u.scannedAt)
check('阿里云会话 s1 有 2 次调用', (u.sessions.find((s) => s.id === 's1') || {}).calls === 2)
check('s2 在阿里云口径下只算 1 次调用', (u.sessions.find((s) => s.id === 's2') || {}).calls === 1)
check('s2 byCloud 含未识别（huawei 不再内置归属）', ((u.sessions.find((s) => s.id === 's2') || {}).byCloud || []).some((c) => c.cloud === 'unknown' && c.calls === 1))
check('阿里云口径下 huawei 调用进 excluded.unknownProviders', JSON.stringify(u.provider && u.provider.unknownProviders) === '[{"provider":"huawei","calls":1,"totalTokens":1020000}]', JSON.stringify(u.provider))
const d19 = u.daily.find((d) => d.date === '2026-12-19')
check('daily 有 12-19', !!d19)
check('12-19 汇总 tokens = 1,201,000', d19 && d19.totalTokens === 1201000, d19 && String(d19.totalTokens))
check('bills 合并缓存 12-19', !!(u.bills && u.bills['2026-12-19'] && u.bills['2026-12-19'].tokens === 10000000), JSON.stringify(u.bills))
const snapFile = join(HOME, '.dsh-aliyun-credit-usage-daily.json')
check('快照文件已写', existsSync(snapFile))
const snap = JSON.parse(readFileSync(snapFile, 'utf8'))
check('快照含 aliyun 口径 12-19', !!(snap.days['2026-12-19'] && snap.days['2026-12-19'].aliyun))
check('快照含 all 口径 12-19', !!(snap.days['2026-12-19'] && snap.days['2026-12-19'].all))
check('快照不再写入 huawei 口径', !(snap.days['2026-12-19'] && 'huawei' in snap.days['2026-12-19']), JSON.stringify(Object.keys(snap.days['2026-12-19'] || {})))

console.log('[2] 删除会话后重扫：历史不缩水（fromSnapshot）')
const before = snap.days['2026-12-19'].aliyun.totalTokens
sessions = sessions.filter((s) => s.session.id === 's1')
const u2 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
const d219 = u2.daily.find((d) => d.date === '2026-12-19')
check('12-19 仍保留全部 tokens', d219 && d219.totalTokens >= before - 1, d219 && String(d219.totalTokens) + ' vs ' + before)
check('12-19 标记 fromSnapshot', d219 && d219.fromSnapshot === true, JSON.stringify(d219 && { f: d219.fromSnapshot, l: d219.localTokens, s: d219.snapshotTokens }))

sessions = [
  mkSession('s1', '阿里云会话', [
    { time: t18, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 100000, cacheRead: 400000, output: 50000 },
    { time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 200000, cacheRead: 800000, output: 100000 },
  ]),
  mkSession('s2', '混合云会话', [
    { time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 10000, cacheRead: 90000, output: 1000 },
    { time: t19, provider: 'huawei', model: 'deepseek-v4.1-flash-1017', input: 300000, cacheRead: 700000, output: 20000 },
  ]),
]
console.log('[3] cloud=all 口径：阿里云与未识别来源都计入')
const u3 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
const s2all = (u3.sessions.find((s) => s.id === 's2') || {})
check('cloud=all 时 s2 有 2 次调用', s2all.calls === 2, String(s2all.calls))
check('cloud=all 时 s2 byCloud 为阿里云 + 未识别', (s2all.byCloud || []).length === 2 && s2all.byCloud.some((c) => c.cloud === 'aliyun') && s2all.byCloud.some((c) => c.cloud === 'unknown'), JSON.stringify(s2all.byCloud))

console.log('[3b] provider-map 只接受阿里云归档；旧 huawei 映射被丢弃')
const pmBad = JSON.parse((await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'provider-map', provider: 'my-proxy', cloud: 'huawei' } })).body)
check('provider-map 拒绝 cloud=huawei', pmBad.ok === false && String(pmBad.error).includes('cloud 只能是 aliyun'), JSON.stringify(pmBad).slice(0, 160))
const pmOk = JSON.parse((await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'provider-map', provider: 'my-proxy', cloud: 'aliyun' } })).body)
check('provider-map 接受 cloud=aliyun 并写入 prefs.providerMap', pmOk.ok === true && pmOk.settings && pmOk.settings.prefs.providerMap['my-proxy'] === 'aliyun', JSON.stringify(pmOk).slice(0, 200))
const pmClear = JSON.parse((await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'provider-map', provider: 'my-proxy', cloud: null } })).body)
check('provider-map 传 null 取消归档', pmClear.ok === true && !('my-proxy' in pmClear.settings.prefs.providerMap), JSON.stringify(pmClear.prefs || {}).slice(0, 160))
check('settings 不再暴露 huawei 归属', !JSON.stringify(pmClear.settings.prefs.providerMap || {}).includes('huawei'))

console.log('[4] 统计起点：自动=插件首次运行的精确时刻；可核对原始 / 起点前 / 全历史')
check('自动起点所在日期为安装当天 12-01', u.usageStart === '2026-12-01', u.usageStart)
check('自动起点 usageStartAuto=true', u.usageStartAuto === true)
check('自动起点精确到秒并带时区日期', u.usageStartLabel === '2026-12-01 10:00:00', u.usageStartLabel)
check('自动起点 ISO 与 installedAt 一致', u.usageStartAt === new Date(Date.parse('2026-12-01T10:00:00+08:00')).toISOString(), u.usageStartAt)
const installedMs = Date.parse('2026-12-01T10:00:00+08:00')
sessions = [
  mkSession('after-install', '安装后', [{ time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 1000, cacheRead: 0, output: 500 }]),
  mkSession('before-install', '安装前', [{ time: installedMs - 1000, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 20000, cacheRead: 0, output: 5000 }]),
]
const uBoundary = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all&refresh=1')
check('安装前 1 秒的调用不计入合计', uBoundary.totals.calls === 1 && uBoundary.totals.totalTokens === 1500, JSON.stringify(uBoundary.totals))
check('rawTotals 保留全部原始扫描量', uBoundary.rawTotals.sessions === 2 && uBoundary.rawTotals.calls === 2 && uBoundary.rawTotals.totalTokens === 26500, JSON.stringify(uBoundary.rawTotals))
check('omitted.beforeStart 单列起点前调用与 tokens', uBoundary.omitted.beforeStart.calls === 1 && uBoundary.omitted.beforeStart.totalTokens === 25000, JSON.stringify(uBoundary.omitted))
check('默认 scopeMode=included', uBoundary.scopeMode === 'included', uBoundary.scopeMode)
const uFull = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all&refresh=1&full=1')
check('full=1 全历史放开起点：包含安装前调用', uFull.totals.calls === 2 && uFull.totals.totalTokens === 26500, JSON.stringify(uFull.totals))
check('full=1 scopeMode=all-history 且 omitted 清零', uFull.scopeMode === 'all-history' && uFull.omitted.beforeStart.calls === 0, uFull.scopeMode + '|' + JSON.stringify(uFull.omitted))
check('full=1 不叠加账单或快照，billNote 说明全历史口径', uFull.billNote.includes('全历史核对模式') && Object.keys(uFull.bills || {}).length === 0, uFull.billNote)
const s4 = await call('/dsh-aliyun-credit/settings.json')
const s4b = JSON.parse(s4.body)
check('settings 带 usageStartEffective 精确时刻', s4b.usageStartEffective === '2026-12-01 10:00:00', s4b.usageStartEffective)
check('settings 带 usageStartAuto=true', s4b.usageStartAuto === true)
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', usageStart: '2026-12-19' } })
const u4 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
check('手动起点 12-19 后不再有 12-18 行', !u4.daily.some((d) => d.date === '2026-12-18'), JSON.stringify(u4.daily.map((d) => d.date)))
check('手动起点 usageStartAuto=false', u4.usageStartAuto === false && u4.usageStart === '2026-12-19', u4.usageStart + '|' + u4.usageStartAuto)
check('手动起点从当天 00:00 起', u4.usageStartLabel === '2026-12-19 00:00', u4.usageStartLabel)
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', usageStart: '' } })

console.log('[5] 按来源排除：默认排除 workbuddy')
const s5 = await call('/dsh-aliyun-credit/settings.json')
const s5b = JSON.parse(s5.body)
check('settings 默认排除 workbuddy', JSON.stringify(s5b.prefs.excludeProviders) === '["workbuddy"]', JSON.stringify(s5b.prefs.excludeProviders))
sessions = [
  mkSession('s6', '正常会话', [{ time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 100000, cacheRead: 0, output: 10000 }]),
  mkSession('s7', 'WorkBuddy 反代会话', [
    { time: t19, provider: 'workbuddy', model: 'claude-sonnet', input: 5000000, cacheRead: 0, output: 500000 },
    { time: t19, provider: 'workbuddy-global', model: 'gpt-x', input: 4000000, cacheRead: 0, output: 400000 },
  ]),
]
const u5 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
check('workbuddy 会话被整体排除', !u5.sessions.some((s) => s.id === 's7'), JSON.stringify(u5.sessions.map((s) => s.id)))
check('正常会话仍计入', u5.sessions.some((s) => s.id === 's6' && s.calls === 1))
check('excludedProviderCalls = 2', u5.excludedProviderCalls === 2, String(u5.excludedProviderCalls))
check('总 tokens 只含正常会话 110,000', u5.totals.totalTokens === 110000, String(u5.totals.totalTokens))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: [] } })
const u5b = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
check('清空排除后 workbuddy 会话回来', u5b.sessions.some((s) => s.id === 's7'), JSON.stringify(u5b.sessions.map((s) => s.id)))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: ['workbuddy'] } })

console.log('[5b] 手动排除来源：在设置里填 huawei 即排除其调用（不依赖后端归属）')
sessions = [
  mkSession('s6b', '阿里云 + 其它来源', [
    { time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 100000, cacheRead: 0, output: 10000 },
    { time: t19, provider: 'huawei', model: 'deepseek-v4.1-flash-1017', input: 300000, cacheRead: 700000, output: 20000 },
  ]),
]
const uHw0 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
check('未手动排除时 cloud=all 计入 huawei 调用', uHw0.totals.calls === 2 && uHw0.totals.totalTokens === 1130000, JSON.stringify(uHw0.totals))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: ['huawei'] } })
const uHw1 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
check('设置 excludeProviders=[huawei] 后其调用被排除', uHw1.totals.calls === 1 && uHw1.totals.totalTokens === 110000, JSON.stringify(uHw1.totals))
check('excludedProviderCalls=1 且 omitted 列出排除来源', uHw1.excludedProviderCalls === 1 && uHw1.omitted.excludedProviders.calls === 1 && uHw1.omitted.excludedProviders.totalTokens === 1020000, JSON.stringify(uHw1.omitted))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: [] } })
const uHw2 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
check('清空排除列表后 huawei 调用恢复计入', uHw2.totals.calls === 2 && uHw2.totals.totalTokens === 1130000, JSON.stringify(uHw2.totals))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: ['workbuddy'] } })

console.log('[6] 多机用量合并：导出快照 → 导入 → 仅 days=all & cloud=all 合并 → 移除')
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: [] } })
sessions = [
  mkSession('s8', '本机会话', [{ time: t19, provider: 'aliyun', model: 'deepseek-v4.1-flash-1214', input: 100000, cacheRead: 0, output: 10000 }]),
]
const u6 = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all&refresh=1')
const baseCalls = u6.totals.calls
const baseTokens = u6.totals.totalTokens
check('合并前 merge.applied=false', u6.merge && u6.merge.applied === false, JSON.stringify(u6.merge))
check('合并前有 machine 标签', typeof u6.machine === 'string' && u6.machine.length > 0, u6.machine)
const snapRes = await json('/dsh-aliyun-credit/usage.json?snapshot=1')
check('snapshot=1 返回快照', snapRes.ok === true && snapRes.snapshot && snapRes.snapshot.kind === 'dsh-aliyun-credit/usage-snapshot', JSON.stringify(snapRes).slice(0, 160))
const fakeSnap = JSON.parse(JSON.stringify(snapRes.snapshot))
fakeSnap.machine = 'OTHER-PC'
fakeSnap.totals = { ...fakeSnap.totals, calls: 3, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5000, totalTokens: 5000, estimatedCost: 0.5 }
fakeSnap.daily = [{ date: '2026-12-19', calls: 3, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5000, estimatedCost: 0.5 }]
fakeSnap.models = [{ model: 'deepseek-v4.1-flash-1214', calls: 3, totalTokens: 5000, estimatedCost: 0.5 }]
const imp = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'usage-import', snapshot: fakeSnap } })
const impB = JSON.parse(imp.body)
check('导入快照成功并回报机器名', impB.ok === true && impB.imported && impB.imported.machine === 'OTHER-PC', JSON.stringify(impB).slice(0, 200))
const u6b = await json('/dsh-aliyun-credit/usage.json?days=30&cloud=all')
check('days=30&cloud=all 不合并：调用次数仍为本机', u6b.totals.calls === baseCalls, u6b.totals.calls + ' vs ' + baseCalls)
check('days=30&cloud=all 不合并：tokens 仍为本机', u6b.totals.totalTokens === baseTokens, u6b.totals.totalTokens + ' vs ' + baseTokens)
check('days=30 时 merge.applied=false 且 reason=days，items 仍列出 OTHER-PC', u6b.merge && u6b.merge.applied === false && u6b.merge.reason === 'days' && u6b.merge.items.some((i) => i.machine === 'OTHER-PC'), JSON.stringify(u6b.merge))
const u6s7 = await json('/dsh-aliyun-credit/usage.json?days=7&cloud=all')
check('days=7&cloud=all 不合并', u6s7.totals.calls === baseCalls && u6s7.totals.totalTokens === baseTokens && u6s7.merge && u6s7.merge.applied === false && u6s7.merge.reason === 'days', JSON.stringify({ t: u6s7.totals, m: u6s7.merge && u6s7.merge.reason }))
const u6ali = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=aliyun')
check('days=all&cloud=aliyun 不合并（快照未按云拆分）', u6ali.totals.calls === baseCalls && u6ali.totals.totalTokens === baseTokens && u6ali.merge && u6ali.merge.applied === false && u6ali.merge.reason === 'cloud', JSON.stringify({ t: u6ali.totals, m: u6ali.merge && u6ali.merge.reason }))
const u6all = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all')
check('days=all&cloud=all 合并：调用次数相加', u6all.totals.calls === baseCalls + 3, u6all.totals.calls + ' vs ' + baseCalls)
check('days=all&cloud=all 合并：tokens 相加', u6all.totals.totalTokens === baseTokens + 5000, u6all.totals.totalTokens + ' vs ' + baseTokens)
check('合并后 merge.applied=true 且列出 OTHER-PC', u6all.merge && u6all.merge.applied === true && u6all.merge.items.some((i) => i.machine === 'OTHER-PC'), JSON.stringify(u6all.merge))
check('合并后本机 local 数值仍是本机', u6all.local && u6all.local.totals.totalTokens === baseTokens, JSON.stringify(u6all.local && u6all.local.totals))
check('合并后 sessions 只有本机会话', u6all.sessions.length === 1 && u6all.sessions[0].id === 's8', JSON.stringify(u6all.sessions.map((s) => s.id)))
/* 混入一份局部范围（days=7）的导入快照：全量合并时它必须被忽略，也不能算作「已接入」的机器。 */
const partialSnap = JSON.parse(JSON.stringify(fakeSnap))
partialSnap.machine = 'PARTIAL-PC'
partialSnap.range = { ...partialSnap.range, days: 7 }
partialSnap.totals = { ...partialSnap.totals, calls: 4, totalTokens: 7000, estimatedCost: 0.7 }
const impPartial = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'usage-import', snapshot: partialSnap } })
check('导入局部范围快照成功', JSON.parse(impPartial.body).ok === true, impPartial.body.slice(0, 160))
const u6mix = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all')
check('局部范围快照不参与全量合并', u6mix.totals.calls === baseCalls + 3 && u6mix.totals.totalTokens === baseTokens + 5000, JSON.stringify(u6mix.totals))
check('merge.items / machines 只列真正参与合并的全历史快照', u6mix.merge && u6mix.merge.applied === true && u6mix.merge.items.some((i) => i.machine === 'OTHER-PC') && !u6mix.merge.items.some((i) => i.machine === 'PARTIAL-PC') && u6mix.merge.machines && u6mix.merge.machines.length === 1 && u6mix.merge.machines[0] === 'OTHER-PC', JSON.stringify(u6mix.merge))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'usage-import-remove', machine: 'PARTIAL-PC' } })
const u6full = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all&full=1&refresh=1')
check('full=1 全历史核对不合并导入快照', u6full.totals.calls === baseCalls && u6full.merge && u6full.merge.applied === false && u6full.merge.reason === 'full', JSON.stringify({ t: u6full.totals, m: u6full.merge && u6full.merge.reason }))
const bad = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'usage-import', snapshot: { kind: 'x' } } })
check('非法快照被拒', JSON.parse(bad.body).ok === false, bad.body.slice(0, 160))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', usageMerge: false } })
const u6c = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all')
check('关闭合并后 totals 回到本机', u6c.totals.calls === baseCalls, String(u6c.totals.calls))
check('关闭合并后 merge.on=false 且 applied=false', u6c.merge && u6c.merge.on === false && u6c.merge.applied === false, JSON.stringify(u6c.merge))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', usageMerge: true } })
const rm = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'usage-import-remove', machine: 'OTHER-PC' } })
check('移除导入机器', JSON.parse(rm.body).ok === true, rm.body.slice(0, 120))
const u6d = await json('/dsh-aliyun-credit/usage.json?days=all&cloud=all')
check('移除后 totals 复原', u6d.totals.calls === baseCalls, String(u6d.totals.calls))
check('移除后 merge.applied=false 且不再列出 OTHER-PC', u6d.merge && u6d.merge.applied === false && !u6d.merge.items.some((i) => i.machine === 'OTHER-PC'), JSON.stringify(u6d.merge))
await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', excludeProviders: ['workbuddy'] } })

/* 节假日年度表：解析 → 写入 → 出现在设置里 → 删除 */
const hp = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-parse', year: 2028, text: '元旦：1月1日放假1天。1月2日、3日调休。' } })
const hpj = JSON.parse(hp.body)
check('holiday-parse 抽出 3 天', hpj.ok === true && hpj.count === 3 && hpj.days.includes('2028-01-03'), hp.body.slice(0, 160))
check('无标题时按填写的 2028 年解析', hpj.year === 2028 && hpj.yearSource === 'input' && hpj.yearCorrected === false, JSON.stringify({ y: hpj.year, s: hpj.yearSource }))
const notice2026 = '国务院办公厅关于2026年部分节假日安排的通知\n一、元旦：1月1日至3日放假。1月4日上班。'
const ha = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-parse', text: notice2026 } })
const haj = JSON.parse(ha.body)
check('年份留空时从标题识别 2026', haj.ok === true && haj.year === 2026 && haj.detectedYear === 2026 && haj.yearSource === 'text' && haj.count === 3, ha.body.slice(0, 240))
check('自动识别的日期属于 2026 且不含补班日 1-04', haj.days.includes('2026-01-03') && !haj.days.includes('2026-01-04') && !haj.days.some((d) => d.startsWith('2028')), haj.days.join(','))
const hw = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-parse', year: 2028, text: notice2026 } })
const hwj = JSON.parse(hw.body)
check('填错年份时以通知标题 2026 为准并标记已更正', hwj.ok === true && hwj.year === 2026 && hwj.requestedYear === 2028 && hwj.yearCorrected === true && hwj.count === 3, hw.body.slice(0, 260))
const hbad = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-import', year: 1800, text: '1月1日' } })
check('holiday-import 拒绝非法年份', JSON.parse(hbad.body).ok === false)
const hno = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-parse', year: null, text: '元旦：1月1日放假1天。' } })
check('无年份且无标题时返回可操作提示', JSON.parse(hno.body).ok === true && JSON.parse(hno.body).count === 0 && JSON.parse(hno.body).warnings.some((w) => w.includes('通知标题')), hno.body.slice(0, 220))
const hi = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-import', year: 2028, text: notice2026 } })
const hij = JSON.parse(hi.body)
check('holiday-import 以通知识别的 2026 为准写入成功', hij.ok === true && hij.year === 2026 && hij.count === 3, hi.body.slice(0, 180))
const hs = await json('/dsh-aliyun-credit/settings.json')
const y2026 = (hs.holidays && hs.holidays.years || []).find((x) => x.year === 2026 && x.external)
const y2028 = (hs.holidays && hs.holidays.years || []).find((x) => x.year === 2028)
check('设置里出现 2026 外部年度、没有误建 2028 外部年度', !!y2026 && y2026.count === 3 && (!y2028 || y2028.external !== true), JSON.stringify({ y2026, y2028 }))
check('schedule 报告外部年份 2026', (hs.schedule && hs.schedule.externalHolidayYears || []).includes(2026), JSON.stringify(hs.schedule && hs.schedule.externalHolidayYears))
const hr = await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'holiday-remove', year: 2026 } })
check('holiday-remove 删除成功', JSON.parse(hr.body).ok === true)
const hs2 = await json('/dsh-aliyun-credit/settings.json')
check('删除后 2026 不再有外部年度', !(hs2.holidays && hs2.holidays.years || []).some((x) => x.year === 2026 && x.external))

cleanup()
const failed = results.filter((r) => !r.ok).length
console.log('\n' + (results.length - failed) + '/' + results.length + ' 通过')
if (failed) process.exitCode = 1

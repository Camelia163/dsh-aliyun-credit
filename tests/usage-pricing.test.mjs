import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CLOUDS,
  DEFAULT_PROVIDER_ALIASES,
  aggregateUsage,
  buildProviderIndex,
  cacheHitRate,
  classifyProvider,
  extractSessionUsage,
  normTokenUsage,
  normProviderKey,
  priceOfCall,
  rangeStart,
} from '../lib/usage.js'
import {
  DEFAULT_PRICE_MODELS,
  MAX_PRICE_ROWS,
  defaultPriceModels,
  loadPricing,
  parsePriceModels,
  pricingPath,
  savePricing,
} from '../lib/pricing.js'

const MODEL = 'deepseek-v4.1-flash-1214'
const at = (iso) => Date.parse(iso)

/* ---------- 模拟 readSession 快照 ---------- */

function snapshot(overrides = {}) {
  return {
    session: { id: 'session-child', createdAt: at('2026-12-20T01:00:00Z'), cwd: 'D:\\work', origin: 'subagent', delegationDepth: 1, title: '头部标题', ...(overrides.session || {}) },
    inheritedEventCount: overrides.inheritedEventCount ?? 2,
    events: overrides.events || [
      { type: 'session/title', seq: 0, time: at('2026-12-20T01:00:00Z'), data: { title: '继承标题' } },
      { type: 'assistant/message', seq: 1, time: at('2026-12-20T02:00:00Z'), data: { usage: { inputTokens: 999, outputTokens: 999, totalTokens: 1998, cacheReadTokens: 0 }, message: { source: { provider: 'p', model: 'inherited' } } } },
      { type: 'session/title', seq: 2, time: at('2026-12-20T03:00:00Z'), data: { title: '最新标题' } },
      { type: 'assistant/message', seq: 3, time: at('2026-12-21T02:00:00Z'), data: { usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 4500, cacheReadTokens: 3000, reasoningTokens: 200, cacheWriteTokens: 10 }, message: { source: { kind: 'model', provider: 'aliyun', model: MODEL } } } },
      { type: 'user/message', seq: 4, time: at('2026-12-21T02:00:01Z'), data: { content: 'hi' } },
    ],
  }
}

test('normTokenUsage：缺省与非法值归零，不是对象返回 null', () => {
  assert.equal(normTokenUsage(null), null)
  assert.equal(normTokenUsage([]), null)
  assert.deepEqual(normTokenUsage({ inputTokens: '12', outputTokens: -3, cacheReadTokens: 1.9, cacheWriteTokens: NaN }), {
    inputTokens: 12, outputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 0, reasoningTokens: 0,
  })
})

test('extractSessionUsage：只统计自有事件，不重复计算 fork 继承前缀', () => {
  const s = extractSessionUsage(snapshot())
  assert.equal(s.id, 'session-child')
  assert.equal(s.title, '最新标题')
  assert.equal(s.origin, 'subagent')
  assert.equal(s.delegationDepth, 1)
  assert.equal(s.inheritedEventCount, 2)
  assert.equal(s.calls.length, 1)
  assert.deepEqual(s.calls[0], {
    time: at('2026-12-21T02:00:00Z'), provider: 'aliyun', model: MODEL,
    inputTokens: 1000, outputTokens: 500, cacheReadTokens: 3000, cacheWriteTokens: 10, reasoningTokens: 200,
  })
  assert.equal(s.lastActivityAt, at('2026-12-21T02:00:00Z'))
})

test('extractSessionUsage：容错缺 usage、缺 source、缺标题与继承计数', () => {
  const s = extractSessionUsage({
    session: { id: 's2', createdAt: 123, origin: { kind: 'side' } },
    events: [
      { type: 'assistant/message', seq: 0, time: 200, data: {} },
      { type: 'assistant/message', seq: 1, time: 300, data: { usage: { inputTokens: 5 }, message: {} } },
    ],
  })
  assert.equal(s.origin, 'side')
  assert.equal(s.title, '')
  assert.equal(s.inheritedEventCount, 0)
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].model, '未知模型')
  assert.equal(s.calls[0].provider, '')
  assert.equal(s.lastActivityAt, 300)
  assert.deepEqual(extractSessionUsage(null).calls, [])
})

test('价格估算：忙时原价、闲时 5 折、午休/周末/节假日/额外假日按闲时', () => {
  const models = defaultPriceModels()
  const usage = { inputTokens: 1000000, cacheReadTokens: 1000000, cacheWriteTokens: 1000000, outputTokens: 1000000, reasoningTokens: 100000 }
  // 2026-12-21 是周一；北京时间 = UTC+8
  const peak = priceOfCall({ time: at('2026-12-21T02:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, [])
  assert.equal(peak.priced, true)
  assert.equal(peak.period, 'peak')
  assert.equal(peak.amount, 12.04) // 2 + 0.04 + 2 + 8
  // 12:00 下班即闲时
  const noon = priceOfCall({ time: at('2026-12-21T04:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, [])
  assert.equal(noon.period, 'offpeak')
  assert.equal(noon.amount, 6.02)
  // 午休 13:00
  assert.equal(priceOfCall({ time: at('2026-12-21T05:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, []).period, 'offpeak')
  // 下午 14:00 上班进入忙时
  assert.equal(priceOfCall({ time: at('2026-12-21T06:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, []).period, 'peak')
  // 周六 10:00 闲时
  assert.equal(priceOfCall({ time: at('2026-12-26T02:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, []).period, 'offpeak')
  // 国庆周四 10:00 法定节假日闲时
  assert.equal(priceOfCall({ time: at('2026-10-01T02:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, []).period, 'offpeak')
  // 额外假日（普通工作日）全天闲时
  assert.equal(priceOfCall({ time: at('2026-12-22T02:00:00Z'), provider: 'aliyun', model: MODEL, ...usage }, models, ['2026-12-22']).period, 'offpeak')
  // 模型 ID 匹配忽略大小写；未收录模型不估算但标忙/闲时
  const lower = priceOfCall({ time: at('2026-12-21T02:00:00Z'), provider: 'aliyun', model: MODEL.toUpperCase(), inputTokens: 1000000 }, models, [])
  assert.equal(lower.amount, 2)
  const unknown = priceOfCall({ time: at('2026-12-21T02:00:00Z'), model: 'no-such-model', inputTokens: 1000000 }, models, [])
  assert.deepEqual([unknown.priced, unknown.amount, unknown.period], [false, 0, 'peak'])
})

test('价格估算：provider/model 优先于裸模型名', () => {
  const models = [
    { model: MODEL, input: 1, cacheRead: 0, cacheWrite: 0, output: 1, offpeak: 0.5 },
    { model: 'aliyun/' + MODEL, input: 4, cacheRead: 0, cacheWrite: 0, output: 8, offpeak: 0.5 },
  ]
  const call = { time: at('2026-12-21T02:00:00Z'), provider: 'aliyun', model: MODEL, inputTokens: 1000000, outputTokens: 1000000 }
  assert.equal(priceOfCall(call, models, []).amount, 12)
  assert.equal(priceOfCall({ ...call, provider: 'other' }, models, []).amount, 2)
})

test('价格估算按供应商区分：同模型多价互不覆盖，阿里云别名命中 alibaba-cn，通用行才跨供应商回退', () => {
  const rows = [
    { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: MODEL, input: 2, cacheRead: 0, cacheWrite: 0, output: 8, offpeak: 0.5 },
    { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'shared-model', input: 1, cacheRead: 0, cacheWrite: 0, output: 1, offpeak: 0.5 },
    { provider: 'openrouter', providerName: 'OpenRouter', model: 'shared-model', input: 10, cacheRead: 0, cacheWrite: 0, output: 20, offpeak: 1 },
    { provider: 'openrouter', providerName: 'OpenRouter', model: 'only-generic-fallback', input: 100, cacheRead: 0, cacheWrite: 0, output: 100, offpeak: 1 },
    { provider: '', providerName: '', model: 'generic-model', input: 3, cacheRead: 0, cacheWrite: 0, output: 3, offpeak: 1 },
  ]
  const call = { time: at('2026-12-21T05:00:00Z'), provider: 'aliyun', model: 'shared-model', inputTokens: 1000000, outputTokens: 1000000 }
  assert.equal(priceOfCall(call, rows, []).amount, 1, 'aliyun 在闲时应命中 alibaba-cn 的 5 折价，而不是 openrouter 或通用价')
  assert.equal(priceOfCall({ ...call, provider: 'openrouter' }, rows, []).amount, 30, 'openrouter 使用自己的价目且闲时不打折')
  assert.equal(priceOfCall({ ...call, provider: 'unknown-provider' }, rows, []).priced, false, '只配置了别家专属价时不应张冠李戴')
  assert.equal(priceOfCall({ ...call, provider: 'unknown-provider', model: 'generic-model' }, rows, []).amount, 6, '供应商留空的行可作为通用价回退')
  assert.equal(priceOfCall({ ...call, provider: 'alibaba-cn' }, rows, []).amount, 1)
  assert.equal(priceOfCall({ ...call, provider: 'dashscope', model: MODEL }, rows, []).amount, 5, 'dashscope/百炼等别名同样命中 alibaba-cn 的 5 折价')
  // 未带 provider 的调用只匹配通用行，不猜供应商。
  assert.equal(priceOfCall({ ...call, provider: '' }, rows, []).priced, false)
  assert.equal(priceOfCall({ ...call, provider: 'openrouter', model: 'only-generic-fallback' }, rows, []).amount, 200)
  const both = [
    ...rows,
    { provider: 'alibaba', providerName: 'Alibaba', model: 'tie-model', input: 5, cacheRead: 0, cacheWrite: 0, output: 0, offpeak: 1 },
    { provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'tie-model', input: 1, cacheRead: 0, cacheWrite: 0, output: 0, offpeak: 1 },
  ]
  assert.equal(priceOfCall({ ...call, provider: 'aliyun', model: 'tie-model', outputTokens: 0 }, both, []).amount, 1, '同组别名并存时 alibaba-cn 优先')
  assert.equal(priceOfCall({ ...call, provider: 'alibaba', model: 'tie-model', outputTokens: 0 }, both, []).amount, 5, '显式 alibaba 精确命中自身')
})

test('缓存命中率与合计 tokens：缓存读在分母内，输出/推理不重复相加', () => {
  assert.equal(cacheHitRate({ inputTokens: 1000000, cacheReadTokens: 3000000, cacheWriteTokens: 0, outputTokens: 9 }), 75)
  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null)
  assert.equal(cacheHitRate({ inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 1 }), 50)
  const agg = aggregateUsage([extractSessionUsage(snapshot())], defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all' })
  assert.equal(agg.totals.totalTokens, 4510)
  assert.equal(agg.totals.inputTokens, 1000)
  assert.equal(agg.totals.cacheReadTokens, 3000)
  assert.equal(agg.totals.cacheWriteTokens, 10)
  assert.equal(agg.totals.outputTokens, 500)
  assert.equal(agg.totals.reasoningTokens, 200)
  assert.equal(agg.totals.cacheHitRate, 74.81)
  assert.equal(agg.totals.calls, 1)
  assert.equal(agg.totals.pricedCalls, 1)
  assert.equal(agg.totals.unpricedCalls, 0)
  // 忙时：1000*2 + 3000*0.04 + 10*2 + 500*8 = 6140 / 1e6
  assert.equal(agg.totals.estimatedCost, 0.00614)
  assert.equal(agg.models.length, 1)
  assert.equal(agg.models[0].model, MODEL)
  assert.equal(agg.daily[0].date, '2026-12-21')
  assert.equal(agg.daily[0].totalTokens, 4510)
  assert.equal(agg.sessions.length, 1)
  assert.equal(agg.sessions[0].id, 'session-child')
  assert.equal(agg.sessions[0].title, '最新标题')
  assert.equal(agg.sessions[0].byModel[0].model, MODEL)
})

test('时间范围：最近 N 个北京自然日含今天；跨零点按北京时间切日', () => {
  const now = at('2026-12-20T16:30:00Z') // 北京 12-21 00:30
  assert.equal(rangeStart('all', now), null)
  assert.equal(rangeStart(1, now), at('2026-12-20T16:00:00Z'))
  assert.equal(rangeStart(7, now), at('2026-12-14T16:00:00Z'))
  const sessions = [
    extractSessionUsage(snapshot({ session: { id: 'today' }, inheritedEventCount: 0, events: [{ type: 'assistant/message', seq: 0, time: at('2026-12-20T16:01:00Z'), data: { usage: { inputTokens: 10, outputTokens: 1 }, message: { source: { model: MODEL } } } }] })),
    extractSessionUsage(snapshot({ session: { id: 'yesterday' }, inheritedEventCount: 0, events: [{ type: 'assistant/message', seq: 0, time: at('2026-12-20T15:59:00Z'), data: { usage: { inputTokens: 20, outputTokens: 2 }, message: { source: { model: MODEL } } } }] })),
  ]
  const one = aggregateUsage(sessions, defaultPriceModels(), { now, days: 1 })
  assert.deepEqual(one.sessions.map((s) => s.id), ['today'])
  assert.deepEqual(one.daily.map((d) => d.date), ['2026-12-21'])
  assert.equal(one.range.from, '2026-12-21')
  assert.equal(one.range.to, '2026-12-21')
  const all = aggregateUsage(sessions, defaultPriceModels(), { now, days: 'all' })
  assert.equal(all.sessions.length, 2)
  assert.deepEqual(all.daily.map((d) => d.date), ['2026-12-20', '2026-12-21'])
})

test('未定价模型：照常统计 tokens，但不计入估算金额；会话按估算金额排序', () => {
  const cheap = extractSessionUsage(snapshot({ session: { id: 'cheap', title: 'A' }, inheritedEventCount: 0, events: [{ type: 'assistant/message', seq: 0, time: at('2026-12-21T02:00:00Z'), data: { usage: { inputTokens: 1000, outputTokens: 100 }, message: { source: { provider: 'aliyun', model: MODEL } } } }] }))
  const free = extractSessionUsage(snapshot({ session: { id: 'free', title: 'B' }, inheritedEventCount: 0, events: [{ type: 'assistant/message', seq: 0, time: at('2026-12-21T02:00:00Z'), data: { usage: { inputTokens: 5000000, outputTokens: 100 }, message: { source: { provider: 'aliyun', model: 'mystery-model' } } } }] }))
  const agg = aggregateUsage([free, cheap], defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all' })
  assert.deepEqual(agg.sessions.map((s) => s.id), ['cheap', 'free'])
  assert.equal(agg.totals.totalTokens, 5000000 + 100 + 1100)
  assert.equal(agg.totals.calls, 2)
  assert.equal(agg.totals.pricedCalls, 1)
  assert.equal(agg.totals.unpricedCalls, 1)
  // 忙时 1000*2 + 100*8 = 2800 / 1e6
  assert.equal(agg.totals.estimatedCost, 0.0028)
  const mystery = agg.models.find((m) => m.model === 'mystery-model')
  assert.equal(mystery.estimatedCost, 0)
  assert.equal(mystery.unpricedCalls, 1)
  assert.equal(mystery.pricedCalls, 0)
  const cheapModel = agg.sessions.find((s) => s.id === 'cheap').byModel[0]
  assert.equal(cheapModel.pricedCalls, 1)
  // 没有调用的会话不会出现在成本列表中
  assert.equal(aggregateUsage([extractSessionUsage({ session: { id: 'empty' }, events: [] })], defaultPriceModels()).sessions.length, 0)
})

/* ---------- 价目表校验与持久化 ---------- */

/* ---------- 云归属识别与按云过滤 ---------- */

test('云归属：只内置阿里云别名与 aliyun-* 前缀；其它云厂商与自定义 provider 一律未识别', () => {
  assert.deepEqual(CLOUDS.map((c) => c.id), ['aliyun'])
  assert.equal(normProviderKey(' Aliyun-Cloud.CS '), 'aliyuncloudcs')
  for (const p of ['aliyun', 'ALIYUN', 'AliyunCloud', 'dashscope', 'bailian', '百炼', '阿里云', '阿里']) {
    assert.equal(classifyProvider(p), 'aliyun', p)
  }
  // 不再内置其它云厂商的归属：华为相关写法与普通自定义 provider 一样归为未识别
  for (const p of ['huawei', 'HuaweiCloudCS', 'hw', '华为云', '华为']) {
    assert.equal(classifyProvider(p), 'unknown', p)
  }
  // 带后缀的写法靠前缀兜底
  assert.equal(classifyProvider('aliyun-bailian-prod'), 'aliyun')
  assert.equal(classifyProvider('huawei-cloud-mrs'), 'unknown')
  // 认不出的写法不能被静默归入任何云
  assert.equal(classifyProvider('my-proxy'), 'unknown')
  assert.equal(classifyProvider(''), 'unknown')
  assert.equal(classifyProvider(null), 'unknown')
  assert.deepEqual(Object.keys(DEFAULT_PROVIDER_ALIASES), ['aliyun'])
})

test('云归属：手动 providerMap 只能归档为阿里云，其它值被忽略；额外别名可扩充', () => {
  const idx = buildProviderIndex({ aliyun: ['my-ali'] }, { 'my-proxy': 'aliyun', 'proxy2': 'huawei' })
  assert.equal(classifyProvider('my-ali', idx), 'aliyun')
  assert.equal(classifyProvider('MY-PROXY', idx), 'aliyun')
  // 旧的 huawei 映射和其它非法值都被忽略
  assert.equal(classifyProvider('proxy2', idx), 'unknown')
  const bad = buildProviderIndex(null, { x: 'gcp' })
  assert.equal(classifyProvider('x', bad), 'unknown')
  assert.equal(DEFAULT_PROVIDER_ALIASES.aliyun.includes('aliyun'), true)
})

test('按云过滤：cloud=aliyun 只累计阿里云，其它来源全部进 excluded/unknownProviders，可手动归档为阿里云', () => {
  const mk = (provider, tokens) => extractSessionUsage(snapshot({
    session: { id: provider + '-sess', title: provider },
    inheritedEventCount: 0,
    events: [{ type: 'assistant/message', seq: 0, time: at('2026-12-21T02:00:00Z'), data: { usage: { inputTokens: tokens, outputTokens: 0 }, message: { source: { provider, model: MODEL } } } }],
  }))
  const sessions = [mk('aliyun', 1000), mk('huawei', 3000), mk('my-proxy', 50)]
  const ali = aggregateUsage(sessions, defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all', cloud: 'aliyun' })
  assert.equal(ali.provider.cloud, 'aliyun')
  assert.equal(ali.provider.label, '阿里云')
  assert.equal(ali.totals.calls, 1)
  assert.equal(ali.totals.totalTokens, 1000)
  assert.equal(ali.sessions.length, 1)
  assert.equal(ali.sessions[0].id, 'aliyun-sess')
  // 没有内置的其它云归属：huawei 和 my-proxy 都归为未识别，合并进同一条 excluded
  assert.deepEqual(ali.provider.excluded, [{ cloud: 'unknown', label: '未识别', calls: 2, totalTokens: 3050 }])
  assert.deepEqual(ali.provider.unknownProviders, [
    { provider: 'huawei', calls: 1, totalTokens: 3000 },
    { provider: 'my-proxy', calls: 1, totalTokens: 50 },
  ])

  // 手动把 my-proxy 归到阿里云后，它会被并入统计
  const withMap = aggregateUsage(sessions, defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all', cloud: 'aliyun', providerMap: { 'my-proxy': 'aliyun' } })
  assert.equal(withMap.totals.calls, 2)
  assert.equal(withMap.totals.totalTokens, 1050)
  assert.deepEqual(withMap.provider.excluded, [{ cloud: 'unknown', label: '未识别', calls: 1, totalTokens: 3000 }])
  assert.deepEqual(withMap.provider.unknownProviders, [{ provider: 'huawei', calls: 1, totalTokens: 3000 }])

  // 把 huawei 映射成 'huawei' 不再是合法归档，不会被识别
  const hwMap = aggregateUsage(sessions, defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all', cloud: 'aliyun', providerMap: { huawei: 'huawei' } })
  assert.equal(hwMap.totals.calls, 1)
  assert.equal(hwMap.provider.excluded[0].calls, 2)

  // cloud=all 不排除任何来源
  const all = aggregateUsage(sessions, defaultPriceModels(), { now: at('2026-12-21T03:00:00Z'), days: 'all', cloud: 'all' })
  assert.equal(all.totals.calls, 3)
  assert.equal(all.totals.totalTokens, 4050)
  assert.deepEqual(all.provider.excluded, [])
  assert.deepEqual(all.provider.unknownProviders, [])
})

test('parsePriceModels：接受数字字符串并归一化，拒绝空模型/重复/负数/非数字/折扣越界/过多行', () => {
  const row = { model: '  abc  ', input: '2', cacheRead: '0.04', cacheWrite: 2, output: 8, offpeak: '0.5' }
  assert.deepEqual(parsePriceModels([row]), [{ provider: '', providerName: '', model: 'abc', input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, offpeak: 0.5 }])
  const withProvider = parsePriceModels([{ ...row, provider: ' alibaba-cn ', providerName: ' Alibaba (China) ', model: ' abc ' }])
  assert.deepEqual(withProvider, [{ provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'abc', input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, offpeak: 0.5 }])
  // 同一模型可在不同供应商下各存一行；同一供应商内仍拒绝重复（大小写与首尾空格归一化）。
  const sameModel = parsePriceModels([
    { ...row, provider: 'alibaba-cn', model: 'Shared' },
    { ...row, provider: 'openrouter', model: 'shared' },
    { ...row, provider: 'alibaba', model: 'shared' },
    { ...row, provider: 'ALIBABA', model: 'another' },
  ])
  assert.equal(sameModel.length, 4)
  assert.throws(() => parsePriceModels([{ ...row, provider: 'alibaba-cn', model: 'shared' }, { ...row, provider: ' Alibaba-CN ', model: 'SHARED' }]), /同一供应商下的模型重复/)
  // 通用价与某供应商专属价同名也允许并存。
  assert.equal(parsePriceModels([row, { ...row, provider: 'aliyun' }]).length, 2)
  // 通用行不保存 providerName；providerName 只在有 provider 时保留。
  assert.equal(parsePriceModels([{ ...row, providerName: 'Orphan Name' }])[0].providerName, '')
  assert.throws(() => parsePriceModels([{ ...row, provider: 'p'.repeat(81) }]), /供应商过长/)
  assert.throws(() => parsePriceModels([{ ...row, provider: 'aliyun', providerName: 'n'.repeat(121) }]), /供应商名称过长/)
  assert.equal(parsePriceModels([]).length, 0)
  const bad = [
    ['非数组', {}, /数组/],
    ['空模型', [{ ...row, model: '   ' }], /模型 ID 不能为空/],
    ['重复', [row, { ...row, model: 'ABC' }], /重复/],
    ['缺字段', [{ ...row, input: undefined }], /不能为空/],
    ['负数', [{ ...row, cacheRead: -1 }], /不能为负数/],
    ['非数字', [{ ...row, output: 'abc' }], /必须是数字/],
    ['过大', [{ ...row, output: 1000001 }], /数值过大/],
    ['折扣为 0', [{ ...row, offpeak: 0 }], /闲时折扣/],
    ['折扣大于 1', [{ ...row, offpeak: 1.1 }], /闲时折扣/],
  ]
  for (const [name, input, re] of bad) assert.throws(() => parsePriceModels(input), re, name)
  const rows = Array.from({ length: MAX_PRICE_ROWS + 1 }, (_, i) => ({ ...row, model: 'm' + i }))
  assert.throws(() => parsePriceModels(rows), /最多 50 行/)
})

test('loadPricing / savePricing：默认参考价、保存后可读、损坏或非法文件回退默认', () => {
  const oldHome = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pricing-test-'))
  process.env.DSH_HOME = dir
  try {
    assert.equal(pricingPath(), join(dir, '.dsh-aliyun-credit-pricing.json'))
    const initial = loadPricing()
    assert.deepEqual(initial.models, defaultPriceModels())
    assert.notEqual(initial.models[0], DEFAULT_PRICE_MODELS[0])
    assert.equal(initial.updatedAt, null)
    assert.equal(initial.currency, 'CNY')
    assert.equal(initial.version, 2)
    assert.equal(initial.models[0].provider, 'alibaba-cn')
    const saved = savePricing([{ model: 'my-model', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2, offpeak: 0.5 }])
    assert.equal(saved.models[0].model, 'my-model')
    assert.equal(saved.version, 2)
    assert.equal(saved.models[0].provider, '')
    assert.equal(Number.isFinite(Date.parse(saved.updatedAt)), true)
    assert.equal(loadPricing().models[0].output, 2)
    assert.equal(JSON.parse(readFileSync(pricingPath(), 'utf8')).models[0].model, 'my-model')
    // 非法输入整体拒绝，文件保持上一次的有效内容
    assert.throws(() => savePricing([{ model: 'x', input: -1, cacheRead: 0, cacheWrite: 0, output: 1, offpeak: 0.5 }]), /不能为负数/)
    assert.equal(loadPricing().models[0].model, 'my-model')
    // 非法 JSON → 默认参考价兜底
    writeFileSync(pricingPath(), '{broken', 'utf8')
    assert.deepEqual(loadPricing().models, defaultPriceModels())
    // 结构合法但字段非法 → 默认参考价兜底
    mkdirSync(dir, { recursive: true })
    writeFileSync(pricingPath(), JSON.stringify({ models: [{ model: 'x', input: -1 }] }), 'utf8')
    assert.deepEqual(loadPricing().models, defaultPriceModels())
    // 旧版 v1 价目（无 provider 字段）仍能读取，按通用行处理；不自动臆测其供应商。
    writeFileSync(pricingPath(), JSON.stringify({ version: 1, updatedAt: '2026-12-21T00:00:00.000Z', models: [{ model: 'legacy-model', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2, offpeak: 1 }] }), 'utf8')
    const legacy = loadPricing()
    assert.equal(legacy.version, 2)
    assert.deepEqual(legacy.models, [{ provider: '', providerName: '', model: 'legacy-model', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2, offpeak: 1 }])
    assert.equal(legacy.updatedAt, '2026-12-21T00:00:00.000Z')
    // 空价目表合法：全部模型只统计 tokens、不估算金额
    savePricing([])
    assert.deepEqual(loadPricing().models, [])
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('每日峰/谷 token 拆分：忙时与闲时的 token 分别计入 peakTokens / offpeakTokens', () => {
  const calls = [
    { time: at('2026-12-18T10:00:00+08:00'), provider: 'aliyun', model: MODEL, inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    { time: at('2026-12-18T22:00:00+08:00'), provider: 'aliyun', model: MODEL, inputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 },
  ]
  const out = aggregateUsage([{ id: 's1', title: 't', calls }], [], { days: 'all', now: at('2026-12-20T12:00:00+08:00'), cloud: 'all' })
  const day = out.daily.find((x) => x.date === '2026-12-18')
  assert.equal(day.totalTokens, 400)
  assert.equal(day.peakTokens, 100)
  assert.equal(day.offpeakTokens, 300)
  assert.equal(out.totals.peakTokens, 100)
  assert.equal(out.totals.offpeakTokens, 300)
})

test('每日快照保留峰/谷拆分，快照覆盖展示时一并回填', async () => {
  const { mergeDay, applyToDaily } = await import('../lib/usage-snapshot.js')
  const doc = { v: 1, updatedAt: null, days: {} }
  mergeDay(doc, '2026-12-18', 'all', { totalTokens: 400, calls: 2, estimatedCost: 0.1, peakTokens: 100, offpeakTokens: 300 })
  assert.equal(doc.days['2026-12-18'].all.peakTokens, 100)
  assert.equal(doc.days['2026-12-18'].all.offpeakTokens, 300)
  const list = applyToDaily([], doc, 'all', '')
  assert.equal(list[0].peakTokens, 100)
  assert.equal(list[0].offpeakTokens, 300)
  // 旧快照没有峰谷字段时保持缺省，界面显示「—」而不是 0
  const legacy = { v: 1, updatedAt: null, days: { '2026-12-17': { all: { totalTokens: 500, calls: 1, estimatedCost: 0.2 } } } }
  const list2 = applyToDaily([], legacy, 'all', '')
  assert.equal(list2[0].peakTokens, undefined)
})

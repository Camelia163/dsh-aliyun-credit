/**
 * DSH 会话 Token / 缓存统计与会话成本估算（纯函数，便于离线单测）。
 *
 * 数据来源：SessionQuery.readSession() 返回的完整逻辑会话。只统计本会话自有事件
 * （seq >= inheritedEventCount），fork 继承来的父会话事件不会重复计费。
 *
 * 口径：
 *   - inputTokens        未命中缓存的输入（新输入）
 *   - cacheReadTokens    缓存读取（命中）
 *   - cacheWriteTokens   缓存写入
 *   - outputTokens       模型输出（reasoningTokens 是其中已披露的推理部分，不重复相加）
 *   - 合计 tokens = 未缓存输入 + 缓存读取 + 缓存写入 + 输出
 *   - 缓存命中率 = 缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）× 100%
 *
 * 成本估算：按每条模型调用发生时的北京时间判断忙/闲时，用对应模型单价计算；
 * 无匹配价目的调用记入 unpricedCalls，不进入 estimatedCost。估算不是账单。
 */
import { dateKey, isPeakAt, normExtra } from './schedule.js'

const DAY_MS = 86400000
const CN_SHIFT_MS = 8 * 3600000

/* ------------------------------------------------------------------ 云归属 */

/**
 * DSH 会话里的 provider 是用户添加模型时自己填的，不保证是 aliyun / huawei。
 * 这里用「内置别名 + 前缀识别 + 用户手动映射」三层判断，尽量把常见写法认出来，
 * 认不出的进 unknown，由界面提示用户手动归档，绝不静默混进统计。
 */
export const CLOUDS = Object.freeze([
  Object.freeze({ id: 'aliyun', label: '阿里云' }),
  Object.freeze({ id: 'huawei', label: '华为云' }),
])

export const DEFAULT_PROVIDER_ALIASES = Object.freeze({
  aliyun: Object.freeze(['aliyun', 'ali', 'aliyuncloud', 'aliyuncloudcs', 'dashscope', 'bailian', '百炼', '阿里云', '阿里']),
  huawei: Object.freeze(['huawei', 'huaweicloud', 'huaweicloudcs', 'hw', '华为云', '华为']),
})

const CLOUD_IDS = CLOUDS.map((c) => c.id)

/** provider 归一化：小写并去掉空格、下划线、连字符、点号等写法差异。 */
export function normProviderKey(raw) {
  return String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase().replace(/[\s_\-.:/]+/g, '')
}

/**
 * 建立 provider → 云 的识别索引。
 * @param aliases {alinyun?: string[], huawei?: string[]} 额外别名（会与内置合并）
 * @param providerMap {[normalizedProvider]: 'aliyun'|'huawei'} 用户手动归档，优先级最高
 */
export function buildProviderIndex(aliases, providerMap) {
  const idx = new Map()
  const merge = (cloud, list) => {
    for (const v of Array.isArray(list) ? list : []) {
      const key = normProviderKey(v)
      if (key && !idx.has(key)) idx.set(key, cloud)
    }
  }
  for (const cloud of CLOUD_IDS) merge(cloud, DEFAULT_PROVIDER_ALIASES[cloud])
  const extra = aliases && typeof aliases === 'object' ? aliases : {}
  for (const cloud of CLOUD_IDS) merge(cloud, extra[cloud])
  const manual = providerMap && typeof providerMap === 'object' ? providerMap : {}
  for (const [raw, cloud] of Object.entries(manual)) {
    const key = normProviderKey(raw)
    if (key && CLOUD_IDS.includes(cloud)) idx.set(key, cloud)
  }
  return idx
}

/** 判断一次调用属于哪个云；无法判断返回 'unknown'。索引可传 Map 或预建对象。 */
export function classifyProvider(raw, index) {
  const key = normProviderKey(raw)
  if (!key) return 'unknown'
  const idx = index instanceof Map ? index : buildProviderIndex(index, null)
  const hit = idx.get(key)
  if (hit) return hit
  /* 兜底：带后缀的写法，如 aliyun-bailian、huawei-cloud-mrs。 */
  if (key.startsWith('aliyun')) return 'aliyun'
  if (key.startsWith('huawei')) return 'huawei'
  return 'unknown'
}

/** 该 provider 是否命中排除关键字（大小写不敏感、按子串匹配）。patterns 为小写字符串数组。 */
export function providerExcluded(raw, patterns) {
  const key = normProviderKey(raw)
  if (!key || !Array.isArray(patterns) || patterns.length === 0) return false
  for (const p of patterns) {
    const s = String(p || '').trim().toLowerCase()
    if (s && key.includes(s)) return true
  }
  return false
}

function roundTo(n, digits) {
  const p = 10 ** digits
  return Math.round((Number(n) + Number.EPSILON) * p) / p
}

function countOf(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/** 规范化 TokenUsage；不是对象时返回 null（代表这条消息没有可用的用量记录）。 */
export function normTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return {
    inputTokens: countOf(raw.inputTokens),
    outputTokens: countOf(raw.outputTokens),
    cacheReadTokens: countOf(raw.cacheReadTokens),
    cacheWriteTokens: countOf(raw.cacheWriteTokens),
    reasoningTokens: countOf(raw.reasoningTokens),
  }
}

function originOf(header) {
  const o = header && header.origin
  if (typeof o === 'string') return o
  if (o && typeof o === 'object' && typeof o.kind === 'string') return o.kind
  return ''
}

/**
 * 从一份 readSession 快照提取本会话的模型调用。
 * 标题取最后一条 session/title（即使标题事件是 fork 继承的也用于展示）；
 * 用量只收 seq >= inheritedEventCount 的 assistant/message。
 */
export function extractSessionUsage(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const header = snap.session && typeof snap.session === 'object' ? snap.session : {}
  const events = Array.isArray(snap.events) ? snap.events : []
  const inheritedRaw = Number(snap.inheritedEventCount)
  const inherited = Number.isFinite(inheritedRaw) ? Math.max(0, Math.trunc(inheritedRaw)) : 0
  const calls = []
  let title = typeof header.title === 'string' ? header.title.trim() : ''
  let lastActivityAt = countOf(header.createdAt)

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'session/title' && ev.data && typeof ev.data.title === 'string' && ev.data.title.trim()) {
      title = ev.data.title.trim()
    }
    const seqNum = Number(ev.seq)
    if (Number.isFinite(seqNum) && seqNum < inherited) continue
    if (ev.type !== 'assistant/message') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const usage = normTokenUsage(data.usage)
    if (!usage) continue
    const time = Number.isFinite(Number(ev.time)) ? Number(ev.time) : lastActivityAt
    if (time > lastActivityAt) lastActivityAt = time
    const msg = data.message && typeof data.message === 'object' ? data.message : {}
    const source = msg.source && typeof msg.source === 'object' ? msg.source : (data.source && typeof data.source === 'object' ? data.source : {})
    const route = data.route && typeof data.route === 'object' ? data.route : {}
    const provider = String(source.provider || route.provider || '').trim()
    const model = String(source.model || route.model || '').trim() || '未知模型'
    calls.push({ time, provider, model, ...usage })
  }

  return {
    id: String(header.id || snap.id || ''),
    title,
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    createdAt: countOf(header.createdAt),
    lastActivityAt,
    origin: originOf(header),
    delegationDepth: countOf(header.delegationDepth),
    inheritedEventCount: inherited,
    calls,
  }
}

function emptyBucket() {
  return {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    estimatedCost: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    peakTokens: 0,
    offpeakTokens: 0,
  }
}

function totalTokensOf(b) {
  return b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens
}

/** 缓存命中率（百分数，保留两位）；没有任何输入时为 null，界面显示「—」。 */
export function cacheHitRate(b) {
  const denom = countOf(b && b.inputTokens) + countOf(b && b.cacheReadTokens) + countOf(b && b.cacheWriteTokens)
  if (denom <= 0) return null
  return roundTo((countOf(b && b.cacheReadTokens) / denom) * 100, 2)
}

function finishBucket(b) {
  return {
    calls: b.calls,
    totalTokens: totalTokensOf(b),
    inputTokens: b.inputTokens,
    cacheReadTokens: b.cacheReadTokens,
    cacheWriteTokens: b.cacheWriteTokens,
    outputTokens: b.outputTokens,
    reasoningTokens: b.reasoningTokens,
    cacheHitRate: cacheHitRate(b),
    estimatedCost: roundTo(b.estimatedCost, 6),
    pricedCalls: b.pricedCalls,
    unpricedCalls: b.unpricedCalls,
    peakTokens: countOf(b.peakTokens),
    offpeakTokens: countOf(b.offpeakTokens),
  }
}

function addToBucket(b, call, priced, amount, period) {
  b.calls += 1
  b.inputTokens += call.inputTokens
  b.cacheReadTokens += call.cacheReadTokens
  b.cacheWriteTokens += call.cacheWriteTokens
  b.outputTokens += call.outputTokens
  b.reasoningTokens += call.reasoningTokens || 0
  if (period === 'peak') b.peakTokens += totalTokensOf(call)
  else if (period === 'offpeak') b.offpeakTokens += totalTokensOf(call)
  if (priced) {
    b.pricedCalls += 1
    b.estimatedCost += amount
  } else {
    b.unpricedCalls += 1
  }
}

/**
 * 估算时的供应商别名组（按优先级从左到右）。DSH 会话里常见的阿里云写法
 * aliyun / dashscope / bailian 都能命中 models.dev 的 alibaba-cn（首选）或 alibaba。
 * 价目行显式写自己的 provider 时仍精确优先，例如导入 alibaba（国际站）就会命中它。
 */
export const PRICE_PROVIDER_ALIASES = Object.freeze([
  Object.freeze(['alibabacn', 'aliyun', 'ali', 'aliyuncloud', 'aliyuncloudcs', 'dashscope', 'bailian', '百炼', '阿里云', '阿里']),
  Object.freeze(['alibaba', 'aliyun', 'ali', 'aliyuncloud', 'aliyuncloudcs', 'dashscope', 'bailian', '百炼', '阿里云', '阿里']),
])

/** 某次调用的 provider 可匹配的价目供应商键，按「精确 → 别名」排序。 */
export function priceProviderCandidates(provider) {
  const key = normProviderKey(provider)
  if (!key) return []
  const out = [key]
  for (const group of PRICE_PROVIDER_ALIASES) {
    if (!group.includes(key)) continue
    /* alibaba-cn 在别名组里排最前，因此 aliyun 这类写法优先命中它，其次才是 alibaba（国际站）。 */
    for (const alias of group) if (!out.includes(alias)) out.push(alias)
  }
  return out
}

function buildPriceIndex(priceModels) {
  /* byProvider: 有供应商的价目（新格式）；byFull/byBare: 无供应商的通用价目（含旧格式）。 */
  const byProvider = new Map()
  const byFull = new Map()
  const byBare = new Map()
  for (const row of Array.isArray(priceModels) ? priceModels : []) {
    if (!row || typeof row !== 'object') continue
    const model = String(row.model || '').trim()
    if (!model) continue
    const modelKey = model.toLowerCase()
    const rawProvider = String(row.provider || '').trim()
    if (rawProvider) {
      const pk = normProviderKey(rawProvider)
      if (!pk) continue
      let bucket = byProvider.get(pk)
      if (!bucket) { bucket = new Map(); byProvider.set(pk, bucket) }
      if (!bucket.has(modelKey)) bucket.set(modelKey, row)
    } else if (modelKey.includes('/')) {
      byFull.set(modelKey, row)
    } else if (!byBare.has(modelKey)) {
      byBare.set(modelKey, row)
    }
  }
  return { byProvider, byFull, byBare }
}

/**
 * 为单次调用匹配价目并计算估算成本。
 * 优先匹配 `provider/model`，否则回退到裸模型 ID；两边都忽略大小写。
 */
export function priceOfCall(call, priceModels, extraHolidays = [], calendar = null) {
  const idx = priceModels && priceModels.byBare instanceof Map && priceModels.byProvider instanceof Map ? priceModels : buildPriceIndex(priceModels)
  const provider = String(call.provider || '').trim().toLowerCase()
  const model = String(call.model || '').trim().toLowerCase()
  let price = null
  if (model && provider) {
    for (const pk of priceProviderCandidates(provider)) {
      const bucket = idx.byProvider.get(pk)
      if (bucket && bucket.has(model)) { price = bucket.get(model); break }
    }
  }
  /* 兼容旧版通用价目：显式带斜杠的 provider/model 优先，其次裸模型名。 */
  if (!price && provider && model) price = idx.byFull.get(provider + '/' + model) || null
  if (!price) price = idx.byBare.get(model) || null
  if (!price) return { priced: false, period: isPeakAt(call.time, extraHolidays, calendar) ? 'peak' : 'offpeak', amount: 0, price: null }
  const peak = isPeakAt(call.time, extraHolidays, calendar)
  const base = (
    countOf(call.inputTokens) * Number(price.input || 0)
    + countOf(call.cacheReadTokens) * Number(price.cacheRead || 0)
    + countOf(call.cacheWriteTokens) * Number(price.cacheWrite || 0)
    + countOf(call.outputTokens) * Number(price.output || 0)
  ) / 1000000
  const amount = base * (peak ? 1 : Number(price.offpeak))
  return { priced: true, period: peak ? 'peak' : 'offpeak', amount: Number.isFinite(amount) ? amount : 0, price }
}

/** 指定时间跨度（含今天的最近 days 个北京自然日）的起点毫秒；days=all 返回 null。 */
export function rangeStart(days, now = Date.now()) {
  if (days === 'all' || days === undefined || days === null) return null
  const n = Math.trunc(Number(days))
  if (!Number.isFinite(n) || n <= 0) return null
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const startToday = Math.floor((t + CN_SHIFT_MS) / DAY_MS) * DAY_MS - CN_SHIFT_MS
  return startToday - (n - 1) * DAY_MS
}

/**
 * 汇总多个已提取会话。
 * @param sessions extractSessionUsage 的返回值数组
 * @param priceModels 价目表行数组
 * @param options { days: 'all'|1|7|30|90|…, now, extraHolidays, cloud: 'aliyun'|'huawei'|'all', providerAliases, providerMap }
 *
 * cloud 指定只统计哪个云；不匹配的调用被排除，并在 provider.excluded 里给出
 * 「另一个云 / 未识别」的调用次数与 tokens，界面据此提示用户，而不是静默混算。
 */
export function aggregateUsage(sessions, priceModels, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const extra = normExtra(options.extraHolidays)
  /* 外部年度节假日表（$DSH_HOME 文件）按年覆盖内置表；没传则用内置表。 */
  const calendar = options.holidays && typeof options.holidays === 'object' ? options.holidays : null
  const cloudFilter = options.cloud === 'all' ? 'all' : (CLOUD_IDS.includes(options.cloud) ? options.cloud : 'all')
  const providerIndex = buildProviderIndex(options.providerAliases, options.providerMap)
  const daysInput = options.days === undefined || options.days === null ? 'all' : options.days
  const numericDays = Number(daysInput)
  const days = daysInput !== 'all' && Number.isFinite(numericDays) && numericDays > 0 ? Math.trunc(numericDays) : 'all'
  const cutoff = rangeStart(days, now)
  const idx = buildPriceIndex(priceModels)
  const totals = emptyBucket()
  const modelMap = new Map()
  const dayMap = new Map()
  const outSessions = []
  const excludedMap = new Map()
  const unknownMap = new Map()

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || !Array.isArray(s.calls)) continue
    /* 原始历史口径：不受页面筛选影响，用于和 DSH 内置的「本会话全历史」统计对账。 */
    const allTimeCalls = s.calls.reduce((n, c) => n + (c ? 1 : 0), 0)
    const allTimeTotalTokens = s.calls.reduce((n, c) => n + (c ? totalTokensOf(c) : 0), 0)
    const sb = emptyBucket()
    const sModels = new Map()
    const sClouds = new Map()
    for (const call of s.calls) {
      if (!call || (cutoff !== null && Number(call.time) < cutoff)) continue
      const cloud = classifyProvider(call.provider, providerIndex)
      if (!sClouds.has(cloud)) sClouds.set(cloud, { calls: 0, totalTokens: 0 })
      const sc = sClouds.get(cloud)
      sc.calls += 1
      sc.totalTokens += totalTokensOf(call)
      if (cloudFilter !== 'all' && cloud !== cloudFilter) {
        if (!excludedMap.has(cloud)) excludedMap.set(cloud, { calls: 0, totalTokens: 0 })
        const ex = excludedMap.get(cloud)
        ex.calls += 1
        ex.totalTokens += totalTokensOf(call)
        if (cloud === 'unknown') {
          const raw = String(call.provider || '').trim() || '(空)'
          if (!unknownMap.has(raw)) unknownMap.set(raw, { calls: 0, totalTokens: 0 })
          const un = unknownMap.get(raw)
          un.calls += 1
          un.totalTokens += totalTokensOf(call)
        }
        continue
      }
      const priced = priceOfCall(call, idx, extra, calendar)
      addToBucket(totals, call, priced.priced, priced.amount, priced.period)
      addToBucket(sb, call, priced.priced, priced.amount, priced.period)
      const modelName = String(call.model || '未知模型')
      if (!modelMap.has(modelName)) modelMap.set(modelName, emptyBucket())
      addToBucket(modelMap.get(modelName), call, priced.priced, priced.amount, priced.period)
      if (!sModels.has(modelName)) sModels.set(modelName, emptyBucket())
      addToBucket(sModels.get(modelName), call, priced.priced, priced.amount, priced.period)
      const day = dateKey(Number(call.time))
      if (!dayMap.has(day)) dayMap.set(day, emptyBucket())
      addToBucket(dayMap.get(day), call, priced.priced, priced.amount, priced.period)
    }
    if (sb.calls === 0) continue
    const byModel = Array.from(sModels.entries())
      .map(([model, b]) => ({ model, ...finishBucket(b) }))
      .sort((a, b) => (b.totalTokens - a.totalTokens) || a.model.localeCompare(b.model))
    const byCloud = Array.from(sClouds.entries())
      .map(([cloud, v]) => {
        const hit = CLOUDS.find((c) => c.id === cloud)
        return { cloud, label: hit ? hit.label : '未识别', calls: v.calls, totalTokens: v.totalTokens, included: cloudFilter === 'all' || cloud === cloudFilter }
      })
      .sort((a, b) => b.totalTokens - a.totalTokens)
    outSessions.push({
      id: s.id || '',
      title: s.title || '',
      cwd: s.cwd || '',
      createdAt: s.createdAt || 0,
      lastActivityAt: s.lastActivityAt || s.createdAt || 0,
      origin: s.origin || '',
      delegationDepth: s.delegationDepth || 0,
      allTimeCalls,
      allTimeTotalTokens,
      ...finishBucket(sb),
      byModel,
      byCloud,
    })
  }

  const models = Array.from(modelMap.entries())
    .map(([model, b]) => ({ model, ...finishBucket(b) }))
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.model.localeCompare(b.model))
  const daily = Array.from(dayMap.entries())
    .map(([date, b]) => ({ date, ...finishBucket(b) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  outSessions.sort((a, b) => (b.estimatedCost - a.estimatedCost) || (b.lastActivityAt - a.lastActivityAt))

  const labelOf = (cloud) => {
    const hit = CLOUDS.find((c) => c.id === cloud)
    return hit ? hit.label : '未识别'
  }
  const excluded = Array.from(excludedMap.entries())
    .map(([cloud, v]) => ({ cloud, label: labelOf(cloud), calls: v.calls, totalTokens: v.totalTokens }))
    .sort((a, b) => b.calls - a.calls)
  const unknownProviders = Array.from(unknownMap.entries())
    .map(([provider, v]) => ({ provider, calls: v.calls, totalTokens: v.totalTokens }))
    .sort((a, b) => b.calls - a.calls)

  return {
    currency: 'CNY',
    generatedAt: new Date(now).toISOString(),
    range: { days, from: cutoff === null ? null : dateKey(cutoff), to: dateKey(now) },
    provider: { cloud: cloudFilter, label: cloudFilter === 'all' ? '全部云' : labelOf(cloudFilter), excluded, unknownProviders },
    totals: finishBucket(totals),
    models,
    daily,
    sessions: outSessions,
  }
}

/** 把一条已聚合的模型调用整理成固定小数位的金额（便于测试/展示）。 */
export function roundMoney(n) {
  return roundTo(Number(n) || 0, 6)
}

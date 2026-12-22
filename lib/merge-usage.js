// 多机用量合并：把其它电脑导出的用量快照与本机用量相加。
// 只合并 token / 调用次数 / 估算成本等本机统计数据；账单、余额、代金券来自云端，不参与。
// 纯函数、无依赖，便于单测。

export const SNAPSHOT_KIND = 'dsh-aliyun-credit/usage-snapshot'
export const SNAPSHOT_VERSION = 1

const NUM_FIELDS = [
  'calls', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens',
  'reasoningTokens', 'estimatedCost', 'pricedCalls', 'unpricedCalls', 'peakTokens', 'offpeakTokens', 'totalTokens',
]

function countOf(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function roundTo(n, digits) {
  const f = Math.pow(10, digits)
  return Math.round((Number(n) || 0) * f) / f
}

function cacheHitRateOf(b) {
  const denom = countOf(b.inputTokens) + countOf(b.cacheReadTokens) + countOf(b.cacheWriteTokens)
  if (denom <= 0) return null
  return roundTo((countOf(b.cacheReadTokens) / denom) * 100, 2)
}

/** 把若干 bucket（已合并的原始字段）整理成对外结构。 */
function finish(b) {
  const parts = countOf(b.inputTokens) + countOf(b.cacheReadTokens) + countOf(b.cacheWriteTokens) + countOf(b.outputTokens)
  return {
    calls: countOf(b.calls),
    /* 有明细时用四段之和；只有总量字段的旧数据回退到 totalTokens，避免合并后归零。 */
    totalTokens: parts > 0 ? parts : countOf(b.totalTokens),
    inputTokens: countOf(b.inputTokens),
    cacheReadTokens: countOf(b.cacheReadTokens),
    cacheWriteTokens: countOf(b.cacheWriteTokens),
    outputTokens: countOf(b.outputTokens),
    reasoningTokens: countOf(b.reasoningTokens),
    cacheHitRate: cacheHitRateOf(b),
    estimatedCost: roundTo(b.estimatedCost, 6),
    pricedCalls: countOf(b.pricedCalls),
    unpricedCalls: countOf(b.unpricedCalls),
    peakTokens: countOf(b.peakTokens),
    offpeakTokens: countOf(b.offpeakTokens),
  }
}

function emptyBucket() {
  const b = {}
  for (const f of NUM_FIELDS) b[f] = 0
  return b
}

function addInto(b, row) {
  if (!row || typeof row !== 'object') return
  for (const f of NUM_FIELDS) b[f] += countOf(row[f])
}

/** 本机用量对象 → 可导出的快照。 */
export function buildSnapshot(payload, meta = {}) {
  const p = payload && typeof payload === 'object' ? payload : {}
  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    machine: String(meta.machine || '未命名电脑').slice(0, 60),
    generatedAt: new Date(Number.isFinite(Number(meta.now)) ? Number(meta.now) : Date.now()).toISOString(),
    range: p.range || null,
    totals: finish(p.totals || {}),
    daily: Array.isArray(p.daily) ? p.daily.map((d) => ({ date: String(d.date || ''), ...finish(d) })) : [],
    models: Array.isArray(p.models) ? p.models.map((m) => ({ model: String(m.model || '未知模型'), ...finish(m) })) : [],
    note: String(meta.note || '').slice(0, 200),
  }
}

/** 校验导入的快照；返回 { ok, error, snapshot }。 */
export function validateSnapshot(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, error: '不是一个 JSON 对象' }
  if (obj.kind !== SNAPSHOT_KIND) return { ok: false, error: '不是本插件导出的用量快照（kind 不匹配）' }
  if (!obj.totals || typeof obj.totals !== 'object') return { ok: false, error: '快照缺少 totals' }
  if (!Array.isArray(obj.daily)) return { ok: false, error: '快照缺少 daily 数组' }
  const machine = String(obj.machine || '').trim() || '未命名电脑'
  return {
    ok: true,
    snapshot: {
      machine: machine.slice(0, 60),
      generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
      range: obj.range && typeof obj.range === 'object' ? obj.range : null,
      totals: finish(obj.totals),
      daily: obj.daily.map((d) => ({ date: String((d && d.date) || ''), ...finish(d || {}) })).filter((d) => d.date),
      models: Array.isArray(obj.models) ? obj.models.map((m) => ({ model: String((m && m.model) || '未知模型'), ...finish(m || {}) })) : [],
      note: typeof obj.note === 'string' ? obj.note.slice(0, 200) : '',
    },
  }
}

/** 快照是否覆盖全历史：range.days 为 'all' 或未记录范围。带 days 的局部快照不能与全量口径相加。 */
export function isFullRangeSnapshot(snapshot) {
  const range = snapshot && snapshot.range
  if (!range || typeof range !== 'object') return true
  return range.days === 'all' || range.days === undefined || range.days === null
}

/** 合并多份 totals。 */
export function sumTotals(list) {
  const b = emptyBucket()
  for (const row of Array.isArray(list) ? list : []) addInto(b, row)
  return finish(b)
}

/** 合并多份 daily（按日期相加），返回按日期升序。 */
export function mergeDaily(arrays) {
  const map = new Map()
  for (const arr of Array.isArray(arrays) ? arrays : []) {
    for (const row of Array.isArray(arr) ? arr : []) {
      const date = String((row && row.date) || '')
      if (!date) continue
      if (!map.has(date)) map.set(date, emptyBucket())
      addInto(map.get(date), row)
    }
  }
  return Array.from(map.entries())
    .map(([date, b]) => ({ date, ...finish(b) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/** 合并多份 models（按模型名相加），按总 tokens 降序。 */
export function mergeModels(arrays) {
  const map = new Map()
  for (const arr of Array.isArray(arrays) ? arrays : []) {
    for (const row of Array.isArray(arr) ? arr : []) {
      const model = String((row && row.model) || '未知模型')
      if (!map.has(model)) map.set(model, emptyBucket())
      addInto(map.get(model), row)
    }
  }
  return Array.from(map.entries())
    .map(([model, b]) => ({ model, ...finish(b) }))
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.model.localeCompare(b.model))
}

/**
 * 把导入的快照合并进本机 payload。
 * 会话列表（sessions）、账单（bills）、provider 提示保持本机不变；
 * totals / daily / models 变为「本机 + 各导入机器」，并附 merged 元信息。
 * 只接受全历史范围的快照；带 days 范围的局部快照会被忽略（调用方需先确认本次查询口径一致）。
 */
export function applySnapshots(payload, snapshots) {
  const base = payload && typeof payload === 'object' ? payload : {}
  const list = (Array.isArray(snapshots) ? snapshots : []).filter((s) => s && s.totals && Array.isArray(s.daily) && isFullRangeSnapshot(s))
  if (list.length === 0) return base
  const allTotals = [base.totals || {}, ...list.map((s) => s.totals)]
  const allDaily = [Array.isArray(base.daily) ? base.daily : [], ...list.map((s) => s.daily)]
  const allModels = [Array.isArray(base.models) ? base.models : [], ...list.map((s) => s.models || [])]
  const localTotals = finish(base.totals || {})
  return {
    ...base,
    totals: sumTotals(allTotals),
    daily: mergeDaily(allDaily),
    models: mergeModels(allModels),
    merged: {
      count: list.length,
      machines: list.map((s) => ({ machine: s.machine, generatedAt: s.generatedAt || '', totals: s.totals })),
      localTotals,
    },
  }
}

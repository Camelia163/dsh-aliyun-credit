/**
 * 本机会话用量的「每日快照」：把每天聚合后的 tokens / 估算金额落盘保存，
 * 这样即使之后删除了会话记录，历史数字也不会变小。
 *
 * 文件：$DSH_HOME/.dsh-aliyun-credit-usage-daily.json
 * 结构：{ v: 1, updatedAt, days: { 'YYYY-MM-DD': { all: {...}, aliyun: {...} } } }
 * 旧文件里其它口径（如已移除的 huawei）在读取时忽略，下次保存时自然清掉。
 *
 * 合并规则是「只增不减」：同一天同口径只保留 totalTokens 更大的一份，
 * 因为同一天里删除会话只会让本地重算结果变小，快照必须保住更大值。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const SNAPSHOT_FILE = '.dsh-aliyun-credit-usage-daily.json'
export const SNAPSHOT_KEEP_DAYS = 400
export const SNAPSHOT_SCOPES = Object.freeze(['all', 'aliyun'])

export function snapshotPath(home) {
  const h = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(h, SNAPSHOT_FILE)
}

function emptyDoc() {
  return { v: 1, updatedAt: null, days: {} }
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const totalTokens = Math.max(0, Math.round(Number(raw.totalTokens) || 0))
  const calls = Math.max(0, Math.round(Number(raw.calls) || 0))
  const estimatedCost = Math.max(0, Number(raw.estimatedCost) || 0)
  if (!totalTokens && !calls) return null
  const out = { totalTokens, calls, estimatedCost }
  /* 峰/谷拆分是后来加的字段：旧快照没有，保持缺省，界面显示「—」而不是编造 0。 */
  if (raw.peakTokens !== undefined || raw.offpeakTokens !== undefined) {
    out.peakTokens = Math.max(0, Math.round(Number(raw.peakTokens) || 0))
    out.offpeakTokens = Math.max(0, Math.round(Number(raw.offpeakTokens) || 0))
  }
  return out
}

/** 读快照；文件损坏或格式不对时返回空文档，不影响主流程。 */
export function loadSnapshots(home) {
  const p = snapshotPath(home)
  if (!existsSync(p)) return emptyDoc()
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    if (!doc || typeof doc !== 'object' || !doc.days || typeof doc.days !== 'object') return emptyDoc()
    const out = emptyDoc()
    out.updatedAt = doc.updatedAt || null
    for (const [date, scopes] of Object.entries(doc.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !scopes || typeof scopes !== 'object') continue
      for (const [scope, entry] of Object.entries(scopes)) {
        if (!SNAPSHOT_SCOPES.includes(scope)) continue
        const clean = sanitizeEntry(entry)
        if (!clean) continue
        if (!out.days[date]) out.days[date] = {}
        out.days[date][scope] = clean
      }
    }
    return out
  } catch {
    return emptyDoc()
  }
}

export function saveSnapshots(doc, home) {
  const p = snapshotPath(home)
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(doc), 'utf8')
    return true
  } catch {
    return false
  }
}

/** 只增不减地写入某天某口径的聚合值；返回是否发生了变化。 */
export function mergeDay(doc, date, scope, entry) {
  if (!doc || !doc.days) return false
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return false
  if (!SNAPSHOT_SCOPES.includes(scope)) return false
  const clean = sanitizeEntry(entry)
  if (!clean) return false
  if (!doc.days[date]) doc.days[date] = {}
  const prev = doc.days[date][scope]
  if (prev && prev.totalTokens >= clean.totalTokens) return false
  doc.days[date][scope] = clean
  return true
}

/** 超过保留天数的旧日期直接丢弃。 */
export function pruneDays(doc, todayKey, keep = SNAPSHOT_KEEP_DAYS) {
  if (!doc || !doc.days) return 0
  const days = Object.keys(doc.days).sort()
  const excess = days.length - keep
  if (excess <= 0) return 0
  let removed = 0
  for (const d of days.slice(0, excess)) {
    if (todayKey && d >= todayKey) continue
    delete doc.days[d]
    removed += 1
  }
  return removed
}

/**
 * 把快照合并进 aggregateUsage 产出的 daily 数组。
 * 只有当某天快照的 totalTokens 大于本地重算值时，才用快照值覆盖展示，
 * 并打上 fromSnapshot / localTokens / snapshotTokens 便于界面提示。
 *
 * sinceKey 是统计起点（安装/手动起点），fromKey/toKey 是本次请求的日期范围：
 * 只回填 [max(sinceKey, fromKey), toKey] 内的快照日，范围外的历史不会混进「最近 N 天」。
 */
export function applyToDaily(daily, doc, scope, sinceKey, fromKey = '', toKey = '') {
  const list = Array.isArray(daily) ? daily.map((d) => ({ ...d })) : []
  const byDate = new Map(list.map((d) => [d.date, d]))
  const snapDays = (doc && doc.days) || {}
  const dayRe = /^\d{4}-\d{2}-\d{2}$/
  const floorKeys = [sinceKey, fromKey].filter((k) => typeof k === 'string' && dayRe.test(k)).sort()
  const floor = floorKeys.length ? floorKeys[floorKeys.length - 1] : ''
  const ceil = typeof toKey === 'string' && dayRe.test(toKey) ? toKey : ''
  for (const [date, scopes] of Object.entries(snapDays)) {
    if (floor && date < floor) continue
    if (ceil && date > ceil) continue
    const snap = scopes && scopes[scope]
    if (!snap || !snap.totalTokens) continue
    const local = byDate.get(date)
    const localTokens = local ? local.totalTokens : 0
    if (snap.totalTokens <= localTokens) continue
    if (local) {
      /* 快照只有 totalTokens/calls/estimatedCost，没有分项：覆盖后必须清掉旧分项，
       * 否则 input+cacheRead+cacheWrite+output 之和会与 totalTokens 对不上。 */
      local.calls = Math.max(Number(local.calls) || 0, Number(snap.calls) || 0)
      local.totalTokens = snap.totalTokens
      local.inputTokens = 0
      local.cacheReadTokens = 0
      local.cacheWriteTokens = 0
      local.outputTokens = 0
      local.reasoningTokens = 0
      local.cacheHitRate = null
      local.pricedCalls = 0
      local.unpricedCalls = 0
      if (snap.peakTokens !== undefined) {
        local.peakTokens = snap.peakTokens
        local.offpeakTokens = snap.offpeakTokens || 0
      } else {
        delete local.peakTokens
        delete local.offpeakTokens
      }
      local.estimatedCost = Math.max(Number(local.estimatedCost) || 0, snap.estimatedCost || 0)
      local.fromSnapshot = true
      local.localTokens = localTokens
      local.snapshotTokens = snap.totalTokens
      local.breakdownUnavailable = true
    } else {
      const entry = {
        date,
        calls: snap.calls || 0,
        totalTokens: snap.totalTokens,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheHitRate: null,
        estimatedCost: snap.estimatedCost || 0,
        pricedCalls: 0,
        unpricedCalls: 0,
        fromSnapshot: true,
        localTokens: 0,
        snapshotTokens: snap.totalTokens,
        breakdownUnavailable: true,
      }
      if (snap.peakTokens !== undefined) { entry.peakTokens = snap.peakTokens; entry.offpeakTokens = snap.offpeakTokens || 0 }
      list.push(entry)
    }
  }
  list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return list
}

/**
 * 其它电脑导出的用量快照存储（本机落盘）。
 *
 * 文件：$DSH_HOME/.dsh-aliyun-credit-usage-imports.json
 * 结构：{ v: 1, updatedAt, items: [ { machine, generatedAt, addedAt, range, totals, daily, models, note } ] }
 *
 * 只保存 token / 调用次数 / 估算成本这类本机统计数据；每台电脑一条，同一台再导入就覆盖旧的。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const IMPORTS_FILE = '.dsh-aliyun-credit-usage-imports.json'
export const MAX_IMPORTS = 12

export function importsPath(home) {
  const h = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(h, IMPORTS_FILE)
}

function emptyDoc() {
  return { v: 1, updatedAt: null, items: [] }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function cleanTotals(t) {
  const src = t && typeof t === 'object' ? t : {}
  const out = {}
  for (const f of ['calls', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'estimatedCost', 'pricedCalls', 'unpricedCalls', 'peakTokens', 'offpeakTokens', 'totalTokens', 'cacheHitRate']) {
    if (src[f] === null) out[f] = null
    else out[f] = num(src[f])
  }
  return out
}

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const machine = String(raw.machine || '').trim()
  if (!machine) return null
  const daily = (Array.isArray(raw.daily) ? raw.daily : [])
    .filter((d) => d && /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')))
    .slice(0, 400)
    .map((d) => ({ date: String(d.date), ...cleanTotals(d) }))
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .filter((m) => m && typeof m === 'object')
    .slice(0, 200)
    .map((m) => ({ model: String(m.model || '未知模型').slice(0, 120), ...cleanTotals(m) }))
  return {
    machine: machine.slice(0, 60),
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt.slice(0, 40) : '',
    addedAt: typeof raw.addedAt === 'string' ? raw.addedAt.slice(0, 40) : new Date().toISOString(),
    range: raw.range && typeof raw.range === 'object' ? { days: raw.range.days, from: raw.range.from, to: raw.range.to } : null,
    totals: cleanTotals(raw.totals),
    daily,
    models,
    note: typeof raw.note === 'string' ? raw.note.slice(0, 200) : '',
  }
}

export function loadImports(home) {
  const p = importsPath(home)
  if (!existsSync(p)) return emptyDoc()
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    const out = emptyDoc()
    out.updatedAt = doc && doc.updatedAt ? doc.updatedAt : null
    for (const raw of Array.isArray(doc && doc.items) ? doc.items : []) {
      const item = cleanItem(raw)
      if (item) out.items.push(item)
    }
    out.items = out.items.slice(0, MAX_IMPORTS)
    return out
  } catch {
    return emptyDoc()
  }
}

export function saveImports(doc, home) {
  const p = importsPath(home)
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify({ v: 1, updatedAt: doc.updatedAt || null, items: doc.items || [] }), 'utf8')
    return true
  } catch {
    return false
  }
}

/** 加入/覆盖一台机器的快照（同名机器直接替换）。返回 { ok, error }。 */
export function addImport(doc, snapshot, now = Date.now()) {
  const item = cleanItem({ ...snapshot, addedAt: new Date(now).toISOString() })
  if (!item) return { ok: false, error: '快照缺少机器名' }
  const list = Array.isArray(doc.items) ? doc.items.filter((x) => x.machine !== item.machine) : []
  if (list.length >= MAX_IMPORTS) return { ok: false, error: '最多合并 ' + MAX_IMPORTS + ' 台电脑，请先删除不用的' }
  list.unshift(item)
  doc.items = list
  doc.updatedAt = new Date(now).toISOString()
  return { ok: true, item }
}

export function removeImport(doc, machine, now = Date.now()) {
  const name = String(machine || '').trim()
  if (!name) return { ok: false, error: '需要 machine' }
  const before = Array.isArray(doc.items) ? doc.items.length : 0
  doc.items = (doc.items || []).filter((x) => x.machine !== name)
  if (doc.items.length === before) return { ok: false, error: '没有这台电脑的快照' }
  doc.updatedAt = new Date(now).toISOString()
  return { ok: true }
}

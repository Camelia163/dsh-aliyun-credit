/**
 * 成本估算用的模型价目表（只读本机 JSON，不调用任何计费接口）。
 *
 * 单位：人民币元 / 百万 tokens。
 * 价格来源说明：
 *   - deepseek-v4.1-flash-1214：按 2026-12-18 阿里云账单原价反推
 *     输入（未缓存）¥2、缓存读 ¥0.04、输出 ¥8；闲时 5 折。
 *     缓存写未在实测账单里出现，暂按输入同价占位。
 *   - deepseek-v4.1-flash-1017：同系列参考占位价，不是官方报价。
 * 价目表可在「用量」页面直接编辑；估算仅供参考，不等于实际账单。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const MAX_PRICE_ROWS = 50
export const PRICE_UNIT = 'CNY / 1M tokens'
export const PRICING_VERSION = 2
/** 阿里云百炼官方在 models.dev 的两个供应商条目。 */
export const ALIBABA_PROVIDER_IDS = Object.freeze(['alibaba-cn', 'alibaba'])
export const DEFAULT_ALIBABA_OFFPEAK = 0.5

export const DEFAULT_PRICE_MODELS = Object.freeze([
  Object.freeze({ provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1214', input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, offpeak: 0.5 }),
  Object.freeze({ provider: 'alibaba-cn', providerName: 'Alibaba (China)', model: 'deepseek-v4.1-flash-1017', input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8, offpeak: 0.5 }),
])

export function defaultPriceModels() {
  return DEFAULT_PRICE_MODELS.map((m) => ({ ...m, providerName: m.providerName }))
}

export function isAlibabaProviderId(id) {
  return ALIBABA_PROVIDER_IDS.includes(String(id || '').trim().toLowerCase())
}

export function pricingPath() {
  const base = process.env.DSH_HOME ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(base, '.dsh-aliyun-credit-pricing.json')
}

function priceNumber(value, label) {
  if (value === null || value === undefined) throw new Error(label + '不能为空')
  if (typeof value === 'string' && value.trim() === '') throw new Error(label + '不能为空')
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(label + '必须是数字')
  if (n < 0) throw new Error(label + '不能为负数')
  if (n > 1e6) throw new Error(label + '数值过大（上限 1000000）')
  return Math.round(n * 1e6) / 1e6
}

/**
 * 严格校验用于保存：任何一行非法都整体拒绝并给出明确原因。
 * provider 为空表示「通用（不限供应商）」；同一模型可以分别保存到多个供应商。
 */
export function parsePriceModels(raw) {
  if (!Array.isArray(raw)) throw new Error('价目表必须是数组')
  if (raw.length > MAX_PRICE_ROWS) throw new Error('价目表最多 ' + MAX_PRICE_ROWS + ' 行')
  const out = []
  const seen = new Set()
  for (let i = 0; i < raw.length; i += 1) {
    const row = raw[i] && typeof raw[i] === 'object' ? raw[i] : {}
    const tag = '第 ' + (i + 1) + ' 行'
    const provider = String(row.provider === null || row.provider === undefined ? '' : row.provider).trim()
    if (provider.length > 80) throw new Error(tag + '：供应商过长（最多 80 个字符）')
    const providerName = provider ? String(row.providerName === null || row.providerName === undefined ? '' : row.providerName).trim() : ''
    if (providerName.length > 120) throw new Error(tag + '：供应商名称过长（最多 120 个字符）')
    const model = String(row.model === null || row.model === undefined ? '' : row.model).trim()
    if (!model) throw new Error(tag + '：模型 ID 不能为空')
    if (model.length > 120) throw new Error(tag + '：模型 ID 过长（最多 120 个字符）')
    const key = (provider ? 'p:' + provider.toLowerCase() : '*') + '\u0000' + model.toLowerCase()
    if (seen.has(key)) throw new Error(tag + '：同一供应商下的模型重复（' + (provider ? provider + ' / ' : '通用 / ') + model + '）')
    seen.add(key)
    const input = priceNumber(row.input, tag + '「输入」')
    const cacheRead = priceNumber(row.cacheRead, tag + '「缓存读」')
    const cacheWrite = priceNumber(row.cacheWrite, tag + '「缓存写」')
    const output = priceNumber(row.output, tag + '「输出」')
    const offpeak = priceNumber(row.offpeak, tag + '「闲时折扣」')
    if (!(offpeak > 0) || offpeak > 1) throw new Error(tag + '「闲时折扣」需在 0（不含）到 1（含）之间，例如 0.5 表示 5 折')
    out.push({ provider, providerName, model, input, cacheRead, cacheWrite, output, offpeak })
  }
  return out
}

function normalizeDoc(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.models)) return { version: PRICING_VERSION, updatedAt: null, models: defaultPriceModels() }
  try {
    /* v1 旧文件没有 provider 字段：按通用价目读取，仍可命中任意供应商的调用。 */
    return { version: PRICING_VERSION, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, models: parsePriceModels(raw.models) }
  } catch {
    /* 手工改坏了文件：退回内置参考价，不阻塞整个余额页。 */
    return { version: PRICING_VERSION, updatedAt: null, models: defaultPriceModels() }
  }
}

export function loadPricing() {
  const file = pricingPath()
  if (!existsSync(file)) return { version: PRICING_VERSION, updatedAt: null, models: defaultPriceModels(), currency: 'CNY', unit: PRICE_UNIT }
  try {
    const doc = normalizeDoc(JSON.parse(readFileSync(file, 'utf8')))
    return { ...doc, currency: 'CNY', unit: PRICE_UNIT }
  } catch {
    return { version: PRICING_VERSION, updatedAt: null, models: defaultPriceModels(), currency: 'CNY', unit: PRICE_UNIT }
  }
}

export function savePricing(rawModels) {
  const models = parsePriceModels(rawModels)
  const doc = { version: PRICING_VERSION, updatedAt: new Date().toISOString(), models }
  const file = pricingPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return { ...doc, currency: 'CNY', unit: PRICE_UNIT }
}

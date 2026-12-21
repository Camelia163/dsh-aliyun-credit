/**
 * models.dev 价目目录（只读公共价格数据，不涉及任何账号密钥）。
 *
 * 上游：https://models.dev/api.json
 * 结构：{ providerId: { id, name, doc, api, models: { modelId: { id, name, cost: {
 *   input, output, cache_read?, cache_write? } } } } }
 * cost 单位是美元 / 百万 tokens。这里只做规范化并落一份本机缓存；
 * 汇率换算（默认 7.2，可改）和并入本地 CNY 价目表由客户端在预览确认后完成。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const MODELS_DEV_URL = 'https://models.dev/api.json'
export const MODELS_DEV_CACHE_FILE = '.dsh-aliyun-credit-models-dev-cache.json'
export const MODELS_DEV_TTL_MS = 12 * 3600 * 1000
export const MODELS_DEV_TIMEOUT_MS = 180000

export function modelsDevCachePath(home) {
  const h = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(h, MODELS_DEV_CACHE_FILE)
}

const usd = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) / 1e6 : null
}

/**
 * 把上游原始对象整理为紧凑目录。只保留至少有一个正向 token 价格的模型：
 * 订阅套餐（如 alibaba-token-plan）的 input/output 全为 0，直接导入会把成本算成 0，故跳过。
 * 上游没给缓存读/写价时按「未缓存输入」价占位（即没有缓存优惠），不凭空给折扣。
 */
export function normalizeModelsDev(raw, fetchedAt) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('models.dev 返回的数据格式不正确')
  const providers = []
  for (const [pid, p] of Object.entries(raw)) {
    if (!p || typeof p !== 'object' || !p.models || typeof p.models !== 'object') continue
    const models = []
    for (const [mid, m] of Object.entries(p.models)) {
      if (!m || typeof m !== 'object') continue
      const cost = m.cost
      if (!cost || typeof cost !== 'object') continue
      const input = usd(cost.input)
      const output = usd(cost.output)
      if (input === null || output === null) continue
      if (!(input > 0) && !(output > 0)) continue
      const cr = usd(cost.cache_read)
      const cw = usd(cost.cache_write)
      models.push({
        id: String(m.id || mid),
        name: String(m.name || m.id || mid),
        input,
        output,
        cacheRead: cr === null ? input : cr,
        cacheWrite: cw === null ? input : cw,
        inferredCache: cr === null || cw === null,
      })
    }
    if (!models.length) continue
    models.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
    providers.push({
      id: String(p.id || pid),
      name: String(p.name || p.id || pid),
      doc: String(p.doc || ''),
      modelCount: models.length,
      models,
    })
  }
  if (!providers.length) throw new Error('models.dev 目录里没有找到带价格的模型（可能返回内容不完整）')
  providers.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id))
  return {
    version: 1,
    source: 'models.dev',
    url: MODELS_DEV_URL,
    currency: 'USD',
    unit: 'USD / 1M tokens',
    fetchedAt: typeof fetchedAt === 'string' ? fetchedAt : new Date().toISOString(),
    providerCount: providers.length,
    modelCount: providers.reduce((n, p) => n + p.modelCount, 0),
    providers,
  }
}

/** 缓存文件是规范化后的目录；损坏/旧版本当作没有缓存，不影响在线获取。 */
export function loadModelsDevCache(home) {
  const file = modelsDevCachePath(home)
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || raw.version !== 1 || raw.source !== 'models.dev' || !Array.isArray(raw.providers) || !raw.providers.length) return null
    if (typeof raw.fetchedAt !== 'string' || !Number.isFinite(Date.parse(raw.fetchedAt))) return null
    return raw
  } catch {
    return null
  }
}

export function saveModelsDevCache(catalog, home) {
  const file = modelsDevCachePath(home)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(catalog) + '\n', { encoding: 'utf8', mode: 0o600 })
  return file
}

/**
 * 读取目录：12 小时内直接用本机缓存；过期或 force 时请求上游。
 * 上游失败但有过期缓存时退回过期缓存并带 warning（离线仍可导入上次拿到的价格）。
 */
export async function loadModelsDevCatalog(options) {
  const opt = options || {}
  const home = opt.home
  const now = typeof opt.now === 'number' ? opt.now : Date.now()
  const ttl = typeof opt.ttlMs === 'number' ? opt.ttlMs : MODELS_DEV_TTL_MS
  const cached = loadModelsDevCache(home)
  const age = cached ? now - Date.parse(cached.fetchedAt) : Infinity
  const fresh = !!cached && age >= 0 && age < ttl
  if (fresh && !opt.force) return { catalog: cached, fromCache: true, stale: false }
  const fetchImpl = opt.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有 fetch，无法访问 models.dev')
  try {
    const resp = await fetchImpl(opt.url || MODELS_DEV_URL, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-aliyun-credit' },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(opt.timeoutMs || MODELS_DEV_TIMEOUT_MS) : undefined,
    })
    if (!resp || !resp.ok) throw new Error('HTTP ' + (resp ? resp.status : '无响应'))
    const text = await resp.text()
    let raw
    try { raw = JSON.parse(text) } catch { throw new Error('返回内容不是合法 JSON（可能下载不完整）') }
    const catalog = normalizeModelsDev(raw, new Date(now).toISOString())
    saveModelsDevCache(catalog, home)
    return { catalog, fromCache: false, stale: false }
  } catch (err) {
    if (cached) return { catalog: cached, fromCache: true, stale: true, warning: '刷新 models.dev 失败，暂用本机旧缓存：' + String((err && err.message) || err) }
    throw new Error('访问 models.dev 失败：' + String((err && err.message) || err))
  }
}

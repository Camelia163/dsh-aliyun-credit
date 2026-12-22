/**
 * Host 半边：阿里云余额/代金券只读查询 + 多账号凭据管理。
 * 全部自带实现（ACS3 签名在 ./lib/bss.js），不依赖任何其它插件包。
 *
 * 账号模型：
 *   - 账号元数据（名称/打码 AK/引用名）存 ~/.dsh/.dsh-aliyun-credit-accounts.json
 *   - 密钥按账号分别存进 DSH 凭据服务（每个账号一对 ref）
 *   - 旧版单账号（ALIYUN_BILLING_AK/SK）首次加载时自动登记为 id=default 的账号
 *   - 用量估算自 v1.14.0 起按「供应商 + 模型」匹配价目（lib/usage.js），价目读写见 lib/pricing.js
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { COUPON_CATEGORIES, callBss, queryAccountIdentity, queryOverview } from './lib/bss.js'
import {
  LEGACY_ACCOUNT_ID,
  LEGACY_AK_REF,
  LEGACY_SK_REF,
  LAYOUTS,
  MAX_ACCOUNTS,
  activeAccount,
  addAccount,
  ensureLegacy,
  findAccount,
  loadAccounts,
  newAccountId,
  normBudget,
 normProviderMap,
  DEFAULT_PREFS,
  normSchedule,
  normUsageStart,
  isValidDateKey,
  normExcludeProviders,
  publicAccounts,
  refsFor,
  removeAccount,
  saveAccounts,
  setActive,
  updateAccount,
} from './lib/accounts.js'
import { HOLIDAYS, normExtra, scheduleInfo } from './lib/schedule.js'
import {
  extractDates,
  holidayMap,
  holidayOverview,
  loadHolidayDoc,
  normDays,
  removeYear,
  saveHolidayDoc,
  setYear,
} from './lib/holidays.js'
import { loadPricing, savePricing } from './lib/pricing.js'
import { loadModelsDevCatalog } from './lib/models-dev.js'
import { aggregateUsage, extractSessionUsage, providerExcluded } from './lib/usage.js'
import { applyToDaily, loadSnapshots, mergeDay, pruneDays, saveSnapshots } from './lib/usage-snapshot.js'
import { applySnapshots, buildSnapshot, isFullRangeSnapshot, validateSnapshot } from './lib/merge-usage.js'
import { MAX_IMPORTS, addImport, loadImports, removeImport, saveImports } from './lib/usage-imports.js'
import { keyOf as billKeyOf, loadBillCache, pruneBills, saveBillCache } from './lib/bill-days.js'

export const OVERVIEW_PATH = '/dsh-aliyun-credit/overview.json'
export const SETTINGS_PATH = '/dsh-aliyun-credit/settings.json'
export const FLOWS_PATH = '/dsh-aliyun-credit/flows.json'
export const USAGE_PATH = '/dsh-aliyun-credit/usage.json'
export const PRICING_PATH = '/dsh-aliyun-credit/pricing.json'
export const MODELS_DEV_PATH = '/dsh-aliyun-credit/models-dev.json'

const DEFAULTS = {
  endpoint: 'business.aliyuncs.com',
  refreshMs: 300000,
}

const LOG_MAX_LINES = 200
const PLUGIN_CLEANUP = Symbol.for('dsh-aliyun-credit.cleanup')
let modelsDevInflight = null

/**
 * 注册本插件专属路由。旧版 DSH 热重载时可能留下同名路由而没执行清理，
 * 这里只覆盖 `/dsh-aliyun-credit/` 命名空间内本插件自己的旧处理器，避免
 * 重载后新代码不可达；不会触碰其它插件的路由。
 */
function registerOwnRoute(ctx, route) {
  const table = ctx.webServer.exact
  if (table && typeof table.delete === 'function' && typeof table.has === 'function' && table.has(route.path)) {
    table.delete(route.path)
  }
  const handler = route && typeof route.handler === 'function' ? route.handler : null
  const wrapped = handler
    ? { ...route, handler: (req, res) => { if (!allowPluginRequest(req, res)) return; return handler(req, res) } }
    : route
  return ctx.webServer.register(wrapped)
}

function logPath() {
  return join(homedir(), '.dsh', '.dsh-aliyun-credit.log')
}

/** 写一行 JSON 日志；超长时保留最后 LOG_MAX_LINES 行（best effort，失败不影响功能）。 */
export function logLine(entry) {
  try {
    const file = logPath()
    mkdirSync(dirname(file), { recursive: true })
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
    let lines = []
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8')
      lines = text.split('\n').filter(Boolean)
    }
    lines.push(line)
    if (lines.length > LOG_MAX_LINES) lines = lines.slice(-LOG_MAX_LINES)
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}

/** credentials.resolve() 返回的形状在版本间不一致：可能是字符串，也可能是 `{ value }`。 */
function pickSecretValue(out) {
  if (typeof out === 'string') return out.length > 0 ? out : null
  if (out && typeof out === 'object' && typeof out.value === 'string' && out.value.length > 0) return out.value
  return null
}

/** 最后兜底：直接读 $DSH_HOME/.credentials.yaml 的 refs（refs 是平铺的 `名称: 值`）。 */
function readCredentialFile(ref) {
  try {
    const file = process.env.DSH_HOME ? join(process.env.DSH_HOME, '.credentials.yaml') : join(homedir(), '.dsh', '.credentials.yaml')
    if (!existsSync(file)) return null
    const text = readFileSync(file, 'utf8')
    const match = new RegExp('^[ \\t]*' + ref + ':[ \\t]*(.+?)[ \\t]*$', 'm').exec(text)
    if (!match) return null
    let value = match[1].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    return value.length > 0 ? value : null
  } catch { return null }
}

async function resolveSecret(ctx, ref) {
  if (!ref) return null
  let service = null
  try {
    service = ctx && (ctx.credentials || (typeof ctx.get === 'function' ? ctx.get('credentials') : null))
  } catch { service = null }
  if (service && typeof service.resolve === 'function') {
    try {
      const out = await service.resolve(ref)
      const value = pickSecretValue(out)
      if (value) return value
      logLine({ event: 'resolve-empty', ref, shape: out === null ? 'null' : typeof out })
    } catch (err) {
      logLine({ event: 'resolve-throw', ref, message: String((err && err.message) || err) })
    }
  } else {
    logLine({ event: 'resolve-no-service', ref })
  }
  const fromFile = readCredentialFile(ref)
  if (fromFile) return fromFile
  const fromEnv = process.env && process.env[ref]
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : null
}

function mask(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  if (value.length <= 8) return '****'
  return value.slice(0, 4) + '****' + value.slice(-4)
}

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 读取请求头（大小写不敏感；Node 的 req.headers 通常是全小写）。 */
function headerOf(req, name) {
  const headers = req && req.headers
  if (!headers || typeof headers !== 'object') return ''
  const raw = headers[name] !== undefined ? headers[name] : headers[name.toLowerCase()]
  if (Array.isArray(raw)) return raw.length ? String(raw[0]) : ''
  return raw === undefined || raw === null ? '' : String(raw)
}

/** 把 Host 头归一成 host[:port]（去掉默认端口、转小写）。 */
function normalizeHost(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  try { return new URL('http://' + s).host.toLowerCase() } catch { return s }
}

/** Origin/Referer 的 host 是否与请求 Host 一致（只比 host:port，兼容反代终止 TLS）。 */
function isSameHost(value, host) {
  const want = normalizeHost(host)
  if (!want) return false
  let url
  try { url = new URL(String(value || '').trim()) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  return url.host.toLowerCase() === want
}

/**
 * 插件路由统一入口的同源防护：
 *   - 写方法必须是 application/json（允许 ;charset 后缀），否则 415；
 *   - 带 Origin/Referer 时必须与请求 Host 同源，否则 403；
 *   - Sec-Fetch-Site: cross-site 一律 403（GET 只读接口同样拦截）；
 *   - 三类头都没有的非浏览器请求（curl/node 脚本）放行。
 */
function allowPluginRequest(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase()
  const host = headerOf(req, 'host')
  const origin = headerOf(req, 'origin')
  const referer = headerOf(req, 'referer')
  const site = headerOf(req, 'sec-fetch-site').trim().toLowerCase()
  if (site === 'cross-site') {
    json(res, 403, { ok: false, error: 'cross-site request rejected' })
    return false
  }
  if (origin && !isSameHost(origin, host)) {
    json(res, 403, { ok: false, error: 'origin not allowed' })
    return false
  }
  if (referer && !isSameHost(referer, host)) {
    json(res, 403, { ok: false, error: 'referer not allowed' })
    return false
  }
  if (WRITE_METHODS.has(method)) {
    const ct = headerOf(req, 'content-type').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') {
      json(res, 415, { ok: false, error: 'Content-Type must be application/json' })
      return false
    }
  }
  return true
}

/** 给异步操作加超时兜底；操作先完成时清掉定时器，避免悬挂的 timer 拖住进程。 */
function raceTimeout(promise, ms, fallback) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1e6) {
        reject(new Error('body too large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (err) { reject(new Error('invalid json: ' + err.message)) }
    })
    req.on('error', reject)
  })
}

/* ---------- 每日流水（DescribeInstanceBill 按天拉取后聚合） ---------- */

const FLOWS_TTL = 10 * 60 * 1000

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

function dayKey(d) {
  return String(d.getFullYear()).padStart(4, '0') + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

function toNum(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function pickItem(it) {
  const parts = typeof it.InstanceID === 'string' && it.InstanceID.indexOf(';') > 0 ? it.InstanceID.split(';') : null
  const model = (parts && parts.length >= 3 && parts[2]) ? parts[2] : (it.InstanceSpec || it.ProductName || '')
  const tokenType = (parts && parts.length >= 4 && parts[3]) ? parts[3] : ''
  const gross = toNum(it.PretaxGrossAmount)
  const coupon = toNum(it.DeductedByCoupons)
  const cash = toNum(it.CashAmount) || toNum(it.PretaxAmount)
  const prepaid = toNum(it.DeductedByPrepaidCard)
  const pkg = toNum(it.DeductedByResourcePackage)
  return {
    product: it.ProductName || it.ProductDetail || it.ProductCode || '',
    item: it.BillingItem || it.ItemName || '',
    instance: typeof it.InstanceID === 'string' ? it.InstanceID : '',
    spec: it.InstanceSpec || '',
    commodityCode: it.CommodityCode || '',
    cycle: it.BillingCycle || '',
    account: it.BillAccountID || it.PayerAccountID || '',
    region: it.Region || '',
    model,
    tokenType,
    usage: toNum(it.Usage),
    usageUnit: it.UsageUnit || '',
    gross,
    discount: toNum(it.InvoiceDiscount),
    coupon,
    cash,
    prepaid,
    pkg,
    payable: toNum(it.PretaxAmount),
    /* 有用量但全链路 0 元 ⇒ 走的是免费额度（当前账户还没有这种行，留作兜底） */
    free: toNum(it.Usage) > 0 && gross === 0 && coupon === 0 && cash === 0 && prepaid === 0 && pkg === 0,
  }
}

/** 单日账单最多翻 10 页（300 行/页）；返回 { items, truncated }，翻满仍有 NextToken 时 truncated=true。 */
const BILL_MAX_PAGES = 10

/** 拉取某一天的后付费明细；NextToken 分页，超过页数上限时标记截断而不是静默丢弃。 */
async function fetchDayBill({ ak, sk, endpoint, date }) {
  const cycle = date.slice(0, 7)
  const items = []
  let token
  let truncated = false
  for (let page = 0; page < BILL_MAX_PAGES; page += 1) {
    const params = {
      BillingCycle: cycle,
      BillingDate: date,
      Granularity: 'DAILY',
      IsBillingItem: 'true',
      MaxResults: '300',
    }
    if (token) params.NextToken = token
    const res = await callBss({ action: 'DescribeInstanceBill', params, ak, sk, endpoint })
    if (!res.ok) throw new Error(res.code + ' ' + String(res.message || ''))
    const data = (res.data && res.data.Data) || {}
    const list = Array.isArray(data.Items) ? data.Items : []
    for (const it of list) items.push(pickItem(it))
    token = data.NextToken
    if (!token) break
    if (page === BILL_MAX_PAGES - 1) truncated = true
  }
  return { items, truncated }
}

/** 日期区间上限：90 天。再多就分次查，避免触发 BSS 限流。 */
const RANGE_MAX_DAYS = 92

/* 账单里按 token 计费的行：InstanceID 里带 input_token_* / output_token_* / *_token_cache_peak|offpeak */
const BILL_TOKEN_TYPE_RE = /token(?:_cache)?_(?:peak|offpeak)$/i

/** 把某一天的账单明细汇总成「百炼 token 用量 + 金额」，作为本机会话估算的校准基准。 */
function summarizeBillTokens(items) {
  let tokens = 0
  let gross = 0
  let cash = 0
  let coupon = 0
  let rows = 0
  for (const it of items) {
    if (!BILL_TOKEN_TYPE_RE.test(String((it && it.tokenType) || ''))) continue
    const usage = toNum(it.usage)
    if (usage <= 0) continue
    rows += 1
    tokens += usage * 1000
    gross += toNum(it.gross)
    cash += toNum(it.cash)
    coupon += toNum(it.coupon)
  }
  const r6 = (n) => Math.round(n * 1e6) / 1e6
  return { tokens: Math.round(tokens), gross: r6(gross), cash: r6(cash), coupon: r6(coupon), rows }
}

/** 校验 'YYYY-MM-DD' 是真实日历日期；返回 UTC 零点毫秒，非法返回 NaN（不把 02-31 滚成 03-03）。 */
function parseDayKey(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return NaN
  const dt = new Date(0)
  dt.setUTCHours(0, 0, 0, 0)
  dt.setUTCFullYear(y, m - 1, d)
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return NaN
  return dt.getTime()
}

/** UTC 毫秒 → 'YYYY-MM-DD'（dateRange 全程用 UTC 做日期算术，避免本地时区/DST 偏移）。 */
function utcDayKey(ms) {
  const d = new Date(ms)
  return String(d.getUTCFullYear()).padStart(4, '0') + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
}

/**
 * 由 days 或 from/to 生成升序日期列表（含首尾）。
 * from/to 必须是真实日历日期且 from <= to，否则安全回退到按 days 的最近 N 天；
 * 区间超过 RANGE_MAX_DAYS 时直接从终点往前生成最近 92 天，不物化超长区间。
 */
export function dateRange({ days, from, to, today = new Date() } = {}) {
  if (from && to) {
    const aMs = parseDayKey(from)
    const bMs = parseDayKey(to)
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs <= bMs) {
      const totalDays = Math.round((bMs - aMs) / 86400000) + 1
      const take = Math.min(RANGE_MAX_DAYS, totalDays)
      const out = []
      for (let i = take - 1; i >= 0; i -= 1) out.push(utcDayKey(bMs - i * 86400000))
      return out
    }
  }
  const n = Math.min(RANGE_MAX_DAYS, Math.max(1, Math.trunc(Number(days) || 7)))
  const out = []
  for (let i = n - 1; i >= 0; i -= 1) out.push(dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)))
  return out
}

async function buildFlows({ ak, sk, endpoint, dates }) {
  const items = []
  const errors = []
  const queue = dates.slice()
  /* 4 路并发：90 天串行要 20s 以上，且更容易撞限流。 */
  const CONCURRENCY = 4
  const runOne = async (date) => {
    try {
      const got = await fetchDayBill({ ak, sk, endpoint, date })
      for (const g of got.items) items.push({ date, ...g })
      if (got.truncated) {
        errors.push({
          date,
          scope: 'bill',
          code: 'BILL_TRUNCATED',
          message: `账单明细超过 ${BILL_MAX_PAGES} 页上限（已取 ${got.items.length} 行），当天数据不完整`,
        })
      }
    } catch (err) {
      errors.push({ date, scope: 'bill', code: 'BILL_ERROR', message: String((err && err.message) || err) })
    }
  }
  const workers = []
  for (let w = 0; w < Math.min(CONCURRENCY, queue.length); w += 1) {
    workers.push((async () => {
      while (queue.length) await runOne(queue.shift())
    })())
  }
  await Promise.all(workers)
  const byDate = (x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0)
  items.sort(byDate)
  errors.sort(byDate)
  return { ok: items.length > 0 || errors.length === 0, days: dates, items, errors, currency: 'CNY', fetchedAt: new Date().toISOString() }
}

/* ---------- 预算：本月累计 / 今日已花（30 分钟缓存，避免频繁打 BSS） ---------- */

const SPEND_TTL = 30 * 60 * 1000

/** 由「预算阈值 + 已花」算告警状态（纯函数，方便单测）。 */
export function budgetStatusOf(budget, spend) {
  const b = normBudget(budget)
  const s = spend && typeof spend === 'object' ? spend : null
  if (!s || (b.day <= 0 && b.month <= 0)) return null
  const day = Number(s.day) || 0
  const month = Number(s.month) || 0
  return {
    dayOver: b.day > 0 && day >= b.day,
    monthOver: b.month > 0 && month >= b.month,
    dayPct: b.day > 0 ? Math.round((day / b.day) * 100) : null,
    monthPct: b.month > 0 ? Math.round((month / b.month) * 100) : null,
    /* 花费数据不完整（有日期拉取失败）时，未超预算只是「目前没看到超」，不是确定结论。 */
    partial: s.partial === true,
  }
}

/** 本月 1 号到今天（含）的日期列表。 */
function monthToDate(today = new Date()) {
  const out = []
  for (let d = 1; d <= today.getDate(); d += 1) out.push(dayKey(new Date(today.getFullYear(), today.getMonth(), d)))
  return out
}

/**
 * 本月累计花费 + 今日花费，按账单原价（PretaxGrossAmount）求和。
 * 结果按账号缓存 30 分钟；拉取失败时返回 null 而不是抛错，避免拖垮整页。
 */
async function buildSpend({ ak, sk, endpoint, accountId, cache }) {
  const now = Date.now()
  const ck = 'spend|' + accountId
  const hit = cache.get(ck)
  if (hit && now - hit.at < SPEND_TTL) return hit.payload
  const today = new Date()
  const dates = monthToDate(today)
  const flow = await buildFlows({ ak, sk, endpoint, dates })
  const perDay = new Map()
  let month = 0
  for (const it of flow.items) {
    const v = Number(it.gross) || 0
    month += v
    perDay.set(it.date, (perDay.get(it.date) || 0) + v)
  }
  const r2 = (n) => Math.round(n * 100) / 100
  const partial = flow.errors.length > 0
  const payload = {
    day: r2(perDay.get(dayKey(today)) || 0),
    month: r2(month),
    monthFrom: dates[0],
    monthTo: dates[dates.length - 1],
    days: dates.length,
    errors: flow.errors.slice(0, 3),
    /* 有日期拉取失败：金额只是下界，标 partial 且绝不写缓存，下次请求重新计算。 */
    partial,
    fetchedAt: new Date().toISOString(),
  }
  if (!partial) cache.set(ck, { at: now, payload })
  return payload
}

const BILL_LOOKBACK_DAYS = 31
const BILL_EMPTY_BACKOFF_MS = 10 * 60 * 1000
const BILL_EMPTY_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000

/**
 * 读取/补齐最近若干天的账单汇总（按阿里云账号去重缓存，出账后即为最终值）。
 * 只用于校准本机会话估算，任何一天失败都静默跳过；
 * 截断或空结果绝不标 final：截断下次继续补，空账单按 retryAt 指数退避重试。
 */
async function usageDayBills({ ak, sk, endpoint, accountId, dates }) {
  const doc = loadBillCache()
  const todayKey = dayKey(new Date())
  const now = Date.now()
  const wanted = Array.from(new Set((Array.isArray(dates) ? dates : []).filter(Boolean)))
    .filter((d) => d < todayKey)
    .sort()
    .slice(-BILL_LOOKBACK_DAYS)
  const queue = wanted.filter((d) => {
    const hit = doc.days[billKeyOf(accountId, d)]
    if (!hit) return true
    if (hit.final) return false
    /* 非 final：截断结果下次继续补；空账单在退避期内不重复请求，过期后重试。 */
    if (hit.retryAt && now < Number(hit.retryAt)) return false
    return true
  })
  let fetched = 0
  const runOne = async (date) => {
    const key = billKeyOf(accountId, date)
    const prev = doc.days[key]
    try {
      const { items, truncated } = await fetchDayBill({ ak, sk, endpoint, date })
      const s = summarizeBillTokens(items)
      /* 截断或空结果只拿到部分数据：若之前已取到更多（例如上次截断留下 3000 行、这次却是空），
       * 保留已取到的较大汇总，不把已有数据冲掉；仍不标 final，下次继续补。 */
      const keepPrev = (cur) => {
        if (!prev || prev.final) return cur
        return {
          tokens: Math.max(Number(prev.tokens) || 0, cur.tokens),
          gross: Math.max(Number(prev.gross) || 0, cur.gross),
          cash: Math.max(Number(prev.cash) || 0, cur.cash),
          coupon: Math.max(Number(prev.coupon) || 0, cur.coupon),
          rows: Math.max(Number(prev.rows) || 0, cur.rows),
        }
      }
      const fetchedAt = new Date().toISOString()
      if (truncated) {
        /* 截断：保留已取到的部分，但绝不标 final，下次请求继续补。 */
        doc.days[key] = { date, accountId, ...keepPrev(s), final: false, truncated: true, emptyCount: 0, retryAt: null, fetchedAt }
        fetched += 1
        return
      }
      if (items.length === 0 || !s.rows) {
        /* 空账单：可能尚未出账，存短期负缓存并指数退避，避免每次刷新都打接口。 */
        const emptyCount = (Number(prev && prev.emptyCount) || 0) + 1
        const backoff = Math.min(BILL_EMPTY_MAX_BACKOFF_MS, BILL_EMPTY_BACKOFF_MS * Math.pow(2, emptyCount - 1))
        doc.days[key] = { date, accountId, ...keepPrev(s), final: false, truncated: false, emptyCount, retryAt: Date.now() + backoff, fetchedAt }
        fetched += 1
        return
      }
      doc.days[key] = { date, accountId, ...s, final: true, truncated: false, emptyCount: 0, retryAt: null, fetchedAt }
      fetched += 1
    } catch { /* 单日失败不影响其它天 */ }
  }
  const workers = []
  for (let w = 0; w < Math.min(3, queue.length); w += 1) {
    workers.push((async () => {
      while (queue.length) await runOne(queue.shift())
    })())
  }
  await Promise.all(workers)
  if (fetched > 0) {
    doc.updatedAt = new Date().toISOString()
    pruneBills(doc)
    saveBillCache(doc)
  }
  const out = {}
  for (const [, v] of Object.entries(doc.days)) {
    if (String(v.accountId) !== String(accountId)) continue
    out[v.date] = { tokens: v.tokens, gross: v.gross, cash: v.cash, coupon: v.coupon, rows: v.rows || 0 }
  }
  return out
}

/**
 * 按“统计口径”重算可用合计：被排除的券类别不计入 total，但仍留在明细里并标注已排除。
 */
function applyCouponPrefs(data, prefs) {
  const exclude = new Set(prefs && Array.isArray(prefs.couponExclude) ? prefs.couponExclude : [])
  const coupons = Array.isArray(data.coupons) ? data.coupons : []
  const counted = coupons.filter((c) => !exclude.has(c.category))
  const couponCounted = counted.reduce((sum, c) => sum + (Number(c.balance) || 0), 0)
  const round2 = (n) => Math.round(n * 100) / 100
  return {
    ...data,
    couponGroups: (data.couponGroups || []).map((g) => ({ ...g, excluded: exclude.has(g.key) })),
    couponCounted: round2(couponCounted),
    couponExcluded: round2(data.couponTotal - couponCounted),
    excludedCount: coupons.length - counted.length,
    couponExclude: [...exclude],
    total: round2(data.cash + data.credit + couponCounted),
  }
}

export function apply(root, config = {}) {
  const previous = globalThis[PLUGIN_CLEANUP]
  if (typeof previous === 'function') {
    try { previous() } catch { /* 旧实例已清理时忽略 */ }
  }
  const state = { ...DEFAULTS, ...(config || {}), cache: new Map(), spendCache: new Map(), legacyChecked: false, usageCache: null, queryCtx: null }
  logLine({ event: 'apply', profile: process.env.DSH_PROFILE || null, endpoint: state.endpoint })

  /** 账号表（懒加载，单实例共享）。 */
  let accState = null

  const disposers = []
  let fiber = null
  let queryFiber = null
  /** 服务就绪后的上下文（webServer/credentials）；未就绪时退回插件自身的 ctx。 */
  let svcCtx = root

  function accounts() {
    if (!accState) accState = loadAccounts()
    return accState
  }

  function persist() {
    try { saveAccounts(accounts()) } catch (err) { logLine({ event: 'accounts-save-fail', message: String((err && err.message) || err) }) }
  }

  /** 首次运行打点：只记一次，用于把用量统计起点自动设成插件首次运行的精确时刻。 */
  function ensureInstalledAt() {
    const doc = accounts()
    if (doc.installedAt) return
    doc.installedAt = Date.now()
    persist()
    logLine({ event: 'install-mark', installedAt: doc.installedAt })
  }

  /** 用量统计起点：手动日期从当天 00:00 起；自动则从插件首次运行的精确时刻起，安装前的调用不会被算入。 */
  function usageBoundary() {
    const doc = accounts()
    const manual = normUsageStart(doc.prefs && doc.prefs.usageStart)
    if (manual) {
      const atMs = Date.parse(manual + 'T00:00:00')
      /* 手动日期必须是真实日历且可解析；否则回退自动起点，避免 atMs=NaN 让后续 toISOString 抛错。 */
      if (Number.isFinite(atMs)) return { key: manual, atMs, auto: false, label: manual + ' 00:00' }
    }
    const inst = Number(doc.installedAt)
    if (Number.isFinite(inst) && inst > 0) {
      const d = new Date(inst)
      const pad = (n) => String(n).padStart(2, '0')
      return {
        key: dayKey(d),
        atMs: inst,
        auto: true,
        label: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      }
    }
    return { key: dayKey(new Date()), atMs: Date.now(), auto: true, label: dayKey(new Date()) + '（首次运行起）' }
  }

  function usageStartKey() {
    return usageBoundary().key
  }

  /** 当前闲忙时状态（含倒计时），随每次请求现算，不受缓存影响。 */
  function sched() {
    const p = accounts().prefs
    const doc = loadHolidayDoc()
    const info = scheduleInfo(Date.now(), normSchedule(p && p.schedule).extraHolidays, holidayMap(doc))
    info.holidays = holidayOverview(doc, HOLIDAYS, new Date().getFullYear())
    return info
  }

  /** 首次运行：把旧的单账号凭据登记成默认账号。 */
  async function hydrateLegacy(ctx) {
    if (state.legacyChecked) return
    state.legacyChecked = true
    const doc = accounts()
    if (doc.accounts.length > 0) return
    const ak = await resolveSecret(ctx, LEGACY_AK_REF)
    const sk = await resolveSecret(ctx, LEGACY_SK_REF)
    if (ak && sk) {
      ensureLegacy(doc, true)
      if (ak) doc.accounts[0].akMasked = mask(ak)
      persist()
      logLine({ event: 'accounts-migrate', id: LEGACY_ACCOUNT_ID, accounts: doc.accounts.length })
    }
  }

    /** 自动命名：用户手填过的名称不动；其余尽量识别成 RAM 用户名，识别不到就写账号 ID。 */
    async function ensureLabels(ctx) {
      const doc = accounts()
      let dirty = false
      for (const a of doc.accounts) {
        const needName = !a.label || a.autoLabel === true
        const needAlias = !a.alias
        if (!needName && !needAlias) continue
        const recent = (a.labelAt && Date.now() - Date.parse(a.labelAt) < 600000)
        if (needName && !needAlias && a.label && recent) continue
        if (!needName && needAlias && a.aliasAt && Date.now() - Date.parse(a.aliasAt) < 600000) continue
        const ak = await resolveSecret(ctx, a.akRef)
        const sk = await resolveSecret(ctx, a.skRef)
        if (!ak || !sk) continue
        let ident = null
        try { ident = await queryAccountIdentity({ ak, sk }) } catch { ident = null }
        if (!ident) continue
        const name = ident.userName || ident.alias || ''
        if (ident.accountId && a.accountId !== ident.accountId) { a.accountId = ident.accountId; dirty = true }
        if (ident.alias && a.alias !== ident.alias) { a.alias = ident.alias; dirty = true }
        a.aliasAt = new Date().toISOString()
        if (needName) {
          const next = name || (ident.accountId ? '账号 ' + ident.accountId : '')
          if (next && next !== a.label) { a.label = next; dirty = true }
          a.labelAt = a.aliasAt
          if (name) a.autoLabel = false
        }
        dirty = true
      }
      if (dirty) persist()
    }

    const labelOf = (acc) => (acc && (acc.label || (acc.accountId ? '账号 ' + acc.accountId : '未命名账号'))) || ''

    function accountOf(query) {
    const id = query && typeof query.get === 'function' ? query.get('account') : null
    if (id) return findAccount(accounts(), id)
    return activeAccount(accounts())
  }

    const buildPayload = async ({ force = false, account = null } = {}) => {
      await hydrateLegacy(svcCtx)
      await ensureLabels(svcCtx)
      const acc = account || activeAccount(accounts())
    const now = Date.now()
    const ck = acc ? acc.id : '__none__'
    const cached = state.cache.get(ck)
    if (!force && cached && now - cached.at < state.refreshMs) return cached.payload

    const fetchedAt = new Date().toISOString()
      const accountInfo = acc ? { id: acc.id, label: labelOf(acc) } : null

    if (!acc) {
      logLine({ event: 'overview-miss', reason: 'no-account' })
      const payload = {
        ok: false,
        fetchedAt,
        stale: false,
        account: null,
        data: null,
        errors: [{ scope: 'credentials', code: 'NoAccounts', message: '还没有添加阿里云账号，请到设置里添加' }],
      }
      state.cache.set(ck, { at: now, payload })
      return payload
    }

    const ak = await resolveSecret(svcCtx, acc.akRef)
    const sk = await resolveSecret(svcCtx, acc.skRef)

    if (!ak || !sk) {
      logLine({ event: 'overview-miss', reason: 'no-credentials', account: acc.id, hasAk: !!ak, hasSk: !!sk })
      const payload = {
        ok: false,
        fetchedAt,
        stale: false,
        account: accountInfo,
        data: null,
          errors: [{ scope: 'credentials', code: 'NoCredentials', message: '账号「' + labelOf(acc) + '」缺少 AK/SK，请在设置里重新填写' }],
      }
      state.cache.set(ck, { at: now, payload })
      return payload
    }

    logLine({ event: 'overview-start', account: acc.id, hasAk: !!ak, hasSk: !!sk, akLen: ak.length, skLen: sk.length })
      try {
        const raw = await queryOverview({ ak, sk, endpoint: state.endpoint })
        const data = applyCouponPrefs(raw, accounts().prefs)
        /* data.ok 可能因代金券部分失败为 false，但已取到的余额/券数据必须原样带给前端。 */
        const payload = { ok: data.ok, fetchedAt, stale: false, account: accountInfo, data, errors: data.errors, partialError: data.partialError || null }
        /* 预算只在设了阈值时才算（每月最多 31 次 DescribeInstanceBill，30 分钟缓存）。 */
        const budget = normBudget(accounts().prefs.budget)
        payload.budget = budget
        payload.spend = null
        payload.budgetStatus = null
        if (budget.day > 0 || budget.month > 0) {
          try {
            const spend = await raceTimeout(
              buildSpend({ ak, sk, endpoint: state.endpoint, accountId: acc.id, cache: state.spendCache }),
              25000,
              null,
            )
            if (spend) {
              payload.spend = spend
              payload.budgetStatus = budgetStatusOf(budget, spend)
            }
          } catch (err) {
            logLine({ event: 'spend-fail', account: acc.id, message: String((err && err.message) || err) })
          }
        }
      state.cache.set(ck, { at: now, payload })
      logLine({ event: 'overview', account: acc.id, ok: payload.ok, errors: payload.errors.map((e) => e.scope + ':' + e.code) })
      return payload
    } catch (err) {
      const payload = { ok: false, fetchedAt, stale: false, account: accountInfo, data: null, errors: [{ scope: 'overview', code: 'Error', message: String((err && err.message) || err) }] }
      state.cache.set(ck, { at: now, payload })
      logLine({ event: 'overview-fail', account: acc.id, message: payload.errors[0].message })
      return payload
    }
  }

  /** 设置页数据：账号清单 + 每个账号的凭据是否存在 + 打码 AK。 */
  async function settingsPayload(ctx) {
      await hydrateLegacy(ctx)
      await ensureLabels(ctx)
      const doc = accounts()
    const list = []
    let dirty = false
    for (const a of doc.accounts) {
      const ak = await resolveSecret(ctx, a.akRef)
      const sk = await resolveSecret(ctx, a.skRef)
      const masked = mask(ak)
      if (masked && masked !== a.akMasked) { a.akMasked = masked; dirty = true }
        list.push({
          id: a.id,
          label: labelOf(a),
          accountId: a.accountId || '',
          alias: a.alias || '',
          autoLabel: a.autoLabel === true,
          hasAk: !!ak,
          hasSk: !!sk,
        active: a.id === doc.activeId,
        lastTestOk: a.lastTestOk === undefined ? null : a.lastTestOk,
        lastTestAt: a.lastTestAt || null,
        legacy: a.legacy === true,
      })
    }
      if (dirty) persist()
      return {
        ok: true,
        accounts: list,
        activeId: doc.activeId,
        maxAccounts: MAX_ACCOUNTS,
        prefs: {
          couponExclude: [...((doc.prefs && doc.prefs.couponExclude) || [])],
          budget: normBudget(doc.prefs && doc.prefs.budget),
          layout: doc.prefs && LAYOUTS.includes(doc.prefs.layout) ? doc.prefs.layout : 'standard',
          schedule: normSchedule(doc.prefs && doc.prefs.schedule),
          providerMap: normProviderMap(doc.prefs && doc.prefs.providerMap),
          usageStart: normUsageStart(doc.prefs && doc.prefs.usageStart),
          excludeProviders: (doc.prefs && doc.prefs.excludeProviders === undefined) ? [...DEFAULT_PREFS.excludeProviders] : normExcludeProviders(doc.prefs && doc.prefs.excludeProviders),
          usageCloudDefault: (doc.prefs && doc.prefs.usageCloudDefault === undefined) ? DEFAULT_PREFS.usageCloudDefault : doc.prefs.usageCloudDefault !== false,
          usageMerge: (doc.prefs && doc.prefs.usageMerge === undefined) ? DEFAULT_PREFS.usageMerge : doc.prefs.usageMerge !== false,
        },
        usageMerge: {
          on: (doc.prefs && doc.prefs.usageMerge === undefined) ? DEFAULT_PREFS.usageMerge : doc.prefs.usageMerge !== false,
          max: MAX_IMPORTS,
          items: loadImports().items.map((it) => ({ machine: it.machine, generatedAt: it.generatedAt, addedAt: it.addedAt, note: it.note, totals: it.totals, range: it.range })),
        },
        usageStartEffective: usageBoundary().label,
        usageStartAuto: usageBoundary().auto,
        installedAt: doc.installedAt || null,
        couponCategories: COUPON_CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
        holidays: holidayOverview(loadHolidayDoc(), HOLIDAYS, new Date().getFullYear()),
        schedule: scheduleInfo(Date.now(), normSchedule(doc.prefs && doc.prefs.schedule).extraHolidays, holidayMap(loadHolidayDoc())),
      }
  }

  /* ---------- 会话 Token / 缓存统计与成本估算（只读 sessionQuery） ---------- */

  const USAGE_CACHE_TTL = 30000

  /** 找到当前运行时的 sessionQuery 服务；它不参与本插件的启动注入，缺失时余额功能照常。 */
  function findQueryService() {
    const candidates = [state.queryCtx, svcCtx, root]
    for (const c of candidates) {
      if (!c) continue
      try {
        const direct = c.sessionQuery
        if (direct && typeof direct.listSessions === 'function' && typeof direct.readSession === 'function') return direct
      } catch { /* 未声明访问权限时忽略 */ }
      try {
        const viaGet = typeof c.get === 'function' ? c.get('sessionQuery') : null
        if (viaGet && typeof viaGet.listSessions === 'function' && typeof viaGet.readSession === 'function') return viaGet
      } catch { /* 服务尚未就绪 */ }
    }
    return null
  }

  /** 全量读取一次会话并提取用量；只把提取后的轻量结果放内存缓存，不落盘、不保留消息正文。 */
  async function scanUsage(query) {
    const startedAt = Date.now()
    const records = await query.listSessions()
    const ids = []
    for (const r of Array.isArray(records) ? records : []) {
      const id = r && r.header && r.header.id ? String(r.header.id) : ''
      if (id) ids.push(id)
    }
    const extracted = new Array(ids.length).fill(null)
    const errors = []
    let failed = 0
    let next = 0
    const worker = async () => {
      for (;;) {
        const i = next
        next += 1
        if (i >= ids.length) return
        try {
          const snap = await query.readSession(ids[i])
          extracted[i] = extractSessionUsage(snap)
        } catch (err) {
          failed += 1
          if (errors.length < 12) errors.push({ id: ids[i], message: String((err && err.message) || err).slice(0, 300) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, () => worker()))
    const sessions = extracted.filter(Boolean)
    logLine({ event: 'usage-scan', total: ids.length, loaded: sessions.length, failed, ms: Date.now() - startedAt })
    return { at: Date.now(), ms: Date.now() - startedAt, sessions, total: ids.length, failed, errors }
  }

  /** 本机电脑名（导出快照时用来区分是哪台机器）。 */
  function machineLabel() {
    try {
      const name = String(hostname() || '').trim()
      return name || '本机'
    } catch {
      return '本机'
    }
  }

  /**
   * 把已导入的其它电脑快照合并进本机用量；返回带 local / merge 元信息的新对象。
   * 导入快照是全历史、未按云拆分的数据：仅当本次查询 days='all'、cloudScope='all' 且非 full 核对模式时
   * 才与本机相加；其它口径（最近 N 天 / 仅阿里云 / full=1 / 关闭合并）一律不合并，只保留本机数据。
   */
  function mergeImportsInto(payload, allow = true, skipReason = '') {
    const prefs = accounts().prefs || {}
    const prefOn = prefs.usageMerge === undefined ? DEFAULT_PREFS.usageMerge : prefs.usageMerge !== false
    const doc = loadImports()
    const local = { totals: payload.totals || {}, daily: payload.daily || [], models: payload.models || [] }
    const items = doc.items.map((it) => ({ machine: it.machine, generatedAt: it.generatedAt, addedAt: it.addedAt, totals: it.totals, range: it.range, note: it.note }))
    const rangeDays = payload.range && payload.range.days !== undefined ? payload.range.days : 'all'
    const cloudScope = payload.cloudScope === 'all' ? 'all' : 'aliyun'
    const fullMode = payload.scopeMode === 'all-history'
    const importable = doc.items.filter((it) => isFullRangeSnapshot(it))
    let skip = ''
    if (!prefOn) skip = 'off'
    else if (!allow) skip = skipReason || 'disabled'
    else if (fullMode) skip = 'full'
    else if (rangeDays !== 'all') skip = 'days'
    else if (cloudScope !== 'all') skip = 'cloud'
    else if (doc.items.length === 0) skip = 'empty'
    else if (importable.length === 0) skip = 'range'
    const notes = {
      off: '多机用量合并已关闭，仅显示本机数据',
      disabled: '当前请求不合并其它电脑快照，仅显示本机数据',
      full: '全历史核对模式只统计本机实际 token，不合并其它电脑快照',
      days: '其它电脑快照是全量历史，仅在「全部时间」范围下合并；当前仅显示本机数据',
      cloud: '其它电脑快照未按云拆分，仅在「全部云」口径下合并；当前仅显示本机数据',
      range: '已导入的快照不是全历史范围，无法与全量口径合并；当前仅显示本机数据',
      empty: '',
    }
    if (skip) {
      return {
        ...payload,
        local,
        merge: {
          on: prefOn,
          max: MAX_IMPORTS,
          applied: false,
          reason: skip,
          skipped: skip !== 'empty',
          note: notes[skip] || '',
          items,
        },
      }
    }
    const mergedPayload = applySnapshots(payload, importable)
    return {
      ...mergedPayload,
      local,
      merge: {
        on: prefOn,
        max: MAX_IMPORTS,
        applied: true,
        reason: '',
        skipped: false,
        note: '',
        /* 只有真正参与相加的全历史快照才算「已接入」；局部范围快照会被忽略，不能计入已接入机器。 */
        items: importable.map((it) => ({ machine: it.machine, generatedAt: it.generatedAt, addedAt: it.addedAt, totals: it.totals, range: it.range, note: it.note })),
        machines: importable.map((it) => it.machine),
      },
    }
  }

  async function usagePayload({ days = 'all', force = false, cloud = 'aliyun', merge = true, full = false } = {}) {
    const now = Date.now()
    const pricing = loadPricing()
    const prefSchedule = normSchedule(accounts().prefs && accounts().prefs.schedule)
    const extra = normExtra(prefSchedule.extraHolidays)
    const providerMap = accounts().prefs && accounts().prefs.providerMap ? accounts().prefs.providerMap : {}
    /* 外部年度节假日表：与内置表合并后传入估算，缺文件时等价于只用内置表。 */
    const holidayCalendar = holidayMap(loadHolidayDoc())
    const cloudScope = cloud === 'all' ? 'all' : 'aliyun'
    const query = findQueryService()
    if (!query) {
      return {
        ok: false,
        code: 'NoSessionQuery',
        error: '当前 DSH 没有提供 sessionQuery 服务，无法读取会话用量；余额与账单功能不受影响。',
        ...aggregateUsage([], [], { days, now, extraHolidays: extra, holidays: holidayCalendar, cloud: cloudScope, providerMap }),
        usageStart: usageBoundary().key,
        usageStartAuto: usageBoundary().auto,
        usageStartLabel: usageBoundary().label,
        usageStartAt: Number.isFinite(usageBoundary().atMs) ? new Date(usageBoundary().atMs).toISOString() : null,
        scopeMode: full ? 'all-history' : 'included',
        rawTotals: { sessions: 0, calls: 0, totalTokens: 0 },
        omitted: { beforeStart: { calls: 0, totalTokens: 0 }, excludedProviders: { calls: 0, totalTokens: 0, names: [] } },
        sessionsTotal: 0,
        failedSessions: 0,
        errors: [],
        pricingUpdatedAt: pricing.updatedAt || null,
      }
    }
    let scan = state.usageCache
    const fromCache = !force && !!scan && now - scan.at < USAGE_CACHE_TTL
    if (!fromCache) {
      scan = await scanUsage(query)
      state.usageCache = scan
    }
    /* 默认只统计安装后（或手动起点后）的调用；full=1 时才临时放开，用于和 DSH 内置的全历史统计核对。 */
    const boundary = usageBoundary()
    const startKey = boundary.key
    const sinceMs = boundary.atMs
    const excludedProviders = normExcludeProviders(accounts().prefs && accounts().prefs.excludeProviders)
    let excludedProviderCalls = 0
    const rawTotals = { sessions: scan.sessions.length, calls: 0, totalTokens: 0 }
    const beforeStart = { calls: 0, totalTokens: 0 }
    const droppedProviders = { calls: 0, totalTokens: 0, names: excludedProviders.slice() }
    const scoped = scan.sessions.map((s) => {
      const calls = []
      for (const c of s.calls || []) {
        if (!c) continue
        const tk = Number(c.inputTokens || 0) + Number(c.outputTokens || 0) + Number(c.cacheReadTokens || 0) + Number(c.cacheWriteTokens || 0)
        rawTotals.calls += 1
        rawTotals.totalTokens += tk
        if (!full) {
          if (Number.isFinite(sinceMs) && Number(c.time) < sinceMs) {
            beforeStart.calls += 1
            beforeStart.totalTokens += tk
            continue
          }
          if (providerExcluded(c.provider, excludedProviders)) {
            excludedProviderCalls += 1
            droppedProviders.calls += 1
            droppedProviders.totalTokens += tk
            continue
          }
        }
        calls.push(c)
      }
      return { ...s, calls }
    }).filter((s) => (s.calls || []).length > 0)
    const baseOpts = { days, now, extraHolidays: extra, holidays: holidayCalendar, providerMap }
    const aggAll = aggregateUsage(scoped, pricing.models, { ...baseOpts, cloud: 'all' })
    const aggAli = aggregateUsage(scoped, pricing.models, { ...baseOpts, cloud: 'aliyun' })
    const byScope = { all: aggAll, aliyun: aggAli }
    const agg = byScope[cloudScope] || aggAll

    /* 每日快照：只增不减，防止历史会话被删/被重写后数字缩水。全历史核对模式不合并快照，保持与内置 token 完全同口径。 */
    const snapDoc = loadSnapshots()
    if (!full) {
      let snapChanged = false
      for (const scope of ['all', 'aliyun']) {
        for (const d of byScope[scope].daily) {
          if (mergeDay(snapDoc, d.date, scope, { totalTokens: d.totalTokens, calls: d.calls, estimatedCost: d.estimatedCost })) snapChanged = true
        }
      }
      if (snapChanged) {
        snapDoc.updatedAt = new Date(now).toISOString()
        pruneDays(snapDoc, dayKey(new Date(now)))
        saveSnapshots(snapDoc)
      }
    }
    /* 快照回填只允许落在本次请求范围 [range.from, range.to] 与统计起点 [startKey, 今天] 的交集内。 */
    const mergedDaily = full ? agg.daily : applyToDaily(agg.daily, snapDoc, cloudScope, startKey, agg.range && agg.range.from, agg.range && agg.range.to)

    /* 账单校准：阿里云账单 T+1 出账，出账后金额不再变，按天永久缓存。 */
    let bills = {}
    let billNote = ''
    if (full) {
      billNote = '全历史核对模式只统计会话实际 token，不叠加每日快照或账单校准。'
    } else try {
      const acc = activeAccount(accounts())
      if (acc) {
        const ak = await resolveSecret(svcCtx, acc.akRef)
        const sk = await resolveSecret(svcCtx, acc.skRef)
        if (ak && sk) {
          /* 首次补齐可能要多打十几次 BSS，限制在 12 秒内返回，剩余的下次刷新继续补。 */
          const got = await raceTimeout(
            usageDayBills({ ak, sk, endpoint: state.endpoint, accountId: String(acc.accountId || acc.id), dates: mergedDaily.map((d) => d.date) }),
            12000,
            null,
          )
          if (got) bills = got
          else billNote = '账单还在后台补齐，稍后刷新即可看到。'
        } else {
          billNote = '当前账号没有可用的 AK/SK，账单校准不可用。'
        }
      }
    } catch (err) {
      billNote = '账单读取失败：' + String((err && err.message) || err)
    }

    const payload = {
      ok: true,
      ...agg,
      daily: mergedDaily,
      bills,
      billNote,
      cloudScope,
      usageStart: startKey,
      usageStartAuto: boundary.auto,
      usageStartLabel: boundary.label,
      usageStartAt: Number.isFinite(boundary.atMs) ? new Date(boundary.atMs).toISOString() : null,
      scopeMode: full ? 'all-history' : 'included',
      rawTotals,
      omitted: { beforeStart, excludedProviders: droppedProviders },
      excludedProviders,
      excludedProviderCalls,
      fromCache,
      scannedAt: new Date(scan.at).toISOString(),
      scanMs: scan.ms || 0,
      sessionsTotal: scan.total,
      failedSessions: scan.failed,
      errors: scan.errors,
      pricingUpdatedAt: pricing.updatedAt || null,
      machine: machineLabel(),
    }
    const rangeDays = payload.range && payload.range.days !== undefined ? payload.range.days : days
    const mergeReason = full ? 'full' : (!merge ? 'disabled' : (rangeDays !== 'all' ? 'days' : (cloudScope !== 'all' ? 'cloud' : '')))
    return mergeImportsInto(payload, !mergeReason, mergeReason)
  }

  const start = (ctx) => {
    logLine({ event: 'web-start', hasWeb: !!(ctx && ctx.webServer), usage: USAGE_PATH, pricing: PRICING_PATH })
    svcCtx = ctx
    ensureInstalledAt()
    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: OVERVIEW_PATH,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || OVERVIEW_PATH, 'http://localhost')
          const payload = await buildPayload({ force: url.searchParams.get('refresh') === '1', account: accountOf(url.searchParams) })
          payload.schedule = sched()
          json(res, 200, payload)
        } catch (err) {
          json(res, 200, { ok: false, fetchedAt: new Date().toISOString(), data: null, errors: [{ scope: 'overview', code: 'Error', message: String((err && err.message) || err) }] })
        }
      },
    }))

    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: SETTINGS_PATH,
      handler: async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase()
        try {
          if (method === 'GET') {
            json(res, 200, await settingsPayload(ctx))
            return
          }
          if (method !== 'POST' && method !== 'PUT') {
            json(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readBody(req)
          await hydrateLegacy(ctx)
          const doc = accounts()
          const action = typeof body.action === 'string' && body.action ? body.action : (body.ak || body.sk ? 'save-legacy' : '')
          const id = typeof body.id === 'string' ? body.id.trim() : ''
          const akIn = typeof body.ak === 'string' && body.ak.trim() ? body.ak.trim() : ''
          const skIn = typeof body.sk === 'string' && body.sk.trim() ? body.sk.trim() : ''
          const labelIn = typeof body.label === 'string' ? body.label.trim() : ''

          logLine({ event: 'settings-post', action, id: id || null, gotAk: !!akIn, gotSk: !!skIn })

          /** 校验一对新凭据：先查余额（有权限才放行），再识别账号/RAM 用户。 */
          const probeNew = async (ak, sk) => {
            const probe = await callBss({ action: 'QueryAccountBalance', ak, sk, endpoint: state.endpoint })
            if (!probe.ok) return { ok: false, error: 'AK/SK 校验失败：' + probe.code + ' ' + String(probe.message || '') }
            const ident = await queryAccountIdentity({ ak, sk })
            return { ok: true, ident }
          }

          if (action === 'test') {
            const acc = findAccount(doc, id)
            if (!acc) { json(res, 200, { ok: false, error: '账号不存在' }); return }
            const ak = await resolveSecret(ctx, acc.akRef)
            const sk = await resolveSecret(ctx, acc.skRef)
            if (!ak || !sk) { json(res, 200, { ok: false, error: '这个账号没有保存 AK/SK' }); return }
            const probe = await callBss({ action: 'QueryAccountBalance', ak, sk, endpoint: state.endpoint })
            const ident = probe.ok ? await queryAccountIdentity({ ak, sk }) : null
            const patch = { lastTestAt: new Date().toISOString(), lastTestOk: probe.ok }
            if (ident && ident.ok) {
              if (ident.accountId) patch.accountId = ident.accountId
              const name = ident.userName || ident.alias
              if (name && acc.autoLabel) { patch.label = name; patch.autoLabel = false }
            }
            updateAccount(doc, id, patch)
            persist()
            json(res, 200, {
              ok: probe.ok,
              error: probe.ok ? undefined : String(probe.code) + ' ' + String(probe.message || ''),
              identity: ident && ident.ok ? { alias: ident.alias, userName: ident.userName } : null,
            })
            return
          }

          if (action === 'add') {
            if (!akIn || !skIn) { json(res, 200, { ok: false, error: '请填写 AccessKey ID 和 Secret' }); return }
            if (doc.accounts.length >= MAX_ACCOUNTS) { json(res, 200, { ok: false, error: '最多保存 ' + MAX_ACCOUNTS + ' 个账号' }); return }
            const probe = await probeNew(akIn, skIn)
            if (!probe.ok) { json(res, 200, { ok: false, error: probe.error }); return }
            const newId = newAccountId(doc)
            const refs = refsFor(newId)
            try {
              await ctx.credentials.set(refs.akRef, akIn)
              await ctx.credentials.set(refs.skRef, skIn)
            } catch (err) {
              json(res, 200, { ok: false, error: '写入凭据失败：' + String((err && err.message) || err) })
              return
            }
              const identLabel = [probe.ident && probe.ident.alias, probe.ident && probe.ident.userName].filter(Boolean).join(' / ')
              const rec = addAccount(doc, { id: newId, label: labelIn || identLabel, akMasked: mask(akIn), akRef: refs.akRef, skRef: refs.skRef })
              if (probe.ident && probe.ident.accountId) rec.accountId = probe.ident.accountId
              if (!rec.label) {
                rec.label = probe.ident && probe.ident.accountId ? '账号 ' + probe.ident.accountId : '账号 ' + doc.accounts.length
                rec.autoLabel = true
              }
            if (!doc.activeId) doc.activeId = newId
            if (body.activate === true) doc.activeId = newId
            persist()
            state.cache.clear()
            logLine({ event: 'account-add', id: newId, label: rec.label, accounts: doc.accounts.length })
              json(res, 200, { ok: true, added: { id: rec.id, label: labelOf(rec) }, settings: await settingsPayload(ctx) })
            return
          }

          if (action === 'update') {
            const acc = findAccount(doc, id)
            if (!acc) { json(res, 200, { ok: false, error: '账号不存在' }); return }
            let akMasked
            if (akIn || skIn) {
              const ak = akIn || (await resolveSecret(ctx, acc.akRef))
              const sk = skIn || (await resolveSecret(ctx, acc.skRef))
              if (!ak || !sk) { json(res, 200, { ok: false, error: 'AK 和 SK 需要一起提供' }); return }
              const probe = await probeNew(ak, sk)
              if (!probe.ok) { json(res, 200, { ok: false, error: probe.error }); return }
              try {
                if (akIn) await ctx.credentials.set(acc.akRef, akIn)
                if (skIn) await ctx.credentials.set(acc.skRef, skIn)
              } catch (err) {
                json(res, 200, { ok: false, error: '写入凭据失败：' + String((err && err.message) || err) })
                return
              }
              akMasked = mask(ak)
            }
              const patch2 = { label: labelIn || undefined, akMasked, lastTestAt: new Date().toISOString(), lastTestOk: true }
              if (patch2 && body.identify === true) {
                const ak2 = await resolveSecret(ctx, acc.akRef)
                const sk2 = await resolveSecret(ctx, acc.skRef)
                if (ak2 && sk2) {
                  const ident2 = await queryAccountIdentity({ ak: ak2, sk: sk2 }).catch(() => null)
                  if (ident2 && ident2.accountId) patch2.accountId = ident2.accountId
                  const nm = ident2 && (ident2.userName || ident2.alias)
                  if (nm && !labelIn && acc.autoLabel) { patch2.label = nm; patch2.autoLabel = false }
                }
              }
              updateAccount(doc, id, patch2)
            persist()
            state.cache.delete(id)
            logLine({ event: 'account-update', id })
            json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
            return
          }

          if (action === 'remove') {
            const acc = findAccount(doc, id)
            if (!acc) { json(res, 200, { ok: false, error: '账号不存在' }); return }
            const gone = removeAccount(doc, id)
            persist()
            state.cache.delete(id)
            /* 尽量把该账号的密钥也清空，避免留下孤儿密钥（清不掉只记日志）。 */
            try {
              await ctx.credentials.set(gone.akRef, '')
              await ctx.credentials.set(gone.skRef, '')
            } catch (err) {
              logLine({ event: 'account-remove-cred-fail', id, message: String((err && err.message) || err) })
            }
            logLine({ event: 'account-remove', id, left: doc.accounts.length })
            json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
            return
          }

            if (action === 'activate') {
              const acc = setActive(doc, id)
              persist()
              logLine({ event: 'account-activate', id: acc.id })
              json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
              return
            }

            if (action === 'prefs') {
              const valid = COUPON_CATEGORIES.map((c) => c.key)
              const hasEx = body.couponExclude !== undefined
              const hasBu = body.budget !== undefined
              const hasLy = body.layout !== undefined
              const hasSc = body.schedule !== undefined
              const hasPm = body.providerMap !== undefined
              const hasUs = body.usageStart !== undefined
              const hasEp = body.excludeProviders !== undefined
              const hasUc = body.usageCloudDefault !== undefined
              const hasUm = body.usageMerge !== undefined
              if (!hasEx && !hasBu && !hasLy && !hasSc && !hasPm && !hasUs && !hasEp && !hasUc && !hasUm) { json(res, 200, { ok: false, error: '需要 couponExclude / budget / layout / schedule / providerMap / usageStart / excludeProviders / usageCloudDefault / usageMerge' }); return }
              if (hasEx && !Array.isArray(body.couponExclude)) { json(res, 200, { ok: false, error: 'couponExclude 必须是数组' }); return }
              if (hasLy && !LAYOUTS.includes(body.layout)) { json(res, 200, { ok: false, error: 'layout 只能是 ' + LAYOUTS.join(' / ') }); return }
              if (hasSc && body.schedule && typeof body.schedule !== 'object') { json(res, 200, { ok: false, error: 'schedule 必须是对象' }); return }
              if (hasPm && (typeof body.providerMap !== 'object' || Array.isArray(body.providerMap))) { json(res, 200, { ok: false, error: 'providerMap 必须是对象' }); return }
              const cur = doc.prefs && typeof doc.prefs === 'object' ? doc.prefs : {}
              doc.prefs = {
                couponExclude: hasEx
                  ? body.couponExclude.filter((k) => typeof k === 'string' && valid.includes(k))
                  : [...(Array.isArray(cur.couponExclude) ? cur.couponExclude : [])],
                budget: hasBu ? normBudget(body.budget) : normBudget(cur.budget),
                layout: hasLy ? body.layout : (LAYOUTS.includes(cur.layout) ? cur.layout : 'standard'),
                schedule: hasSc ? normSchedule(body.schedule) : normSchedule(cur.schedule),
                providerMap: hasPm ? normProviderMap(body.providerMap) : normProviderMap(cur.providerMap),
                usageStart: hasUs ? normUsageStart(body.usageStart) : normUsageStart(cur.usageStart),
                excludeProviders: hasEp ? normExcludeProviders(body.excludeProviders) : (cur.excludeProviders === undefined ? [...DEFAULT_PREFS.excludeProviders] : normExcludeProviders(cur.excludeProviders)),
                usageCloudDefault: hasUc ? body.usageCloudDefault !== false : (cur.usageCloudDefault === undefined ? DEFAULT_PREFS.usageCloudDefault : cur.usageCloudDefault !== false),
                usageMerge: hasUm ? body.usageMerge !== false : (cur.usageMerge === undefined ? DEFAULT_PREFS.usageMerge : cur.usageMerge !== false),
              }
              persist()
              state.cache.clear()
              state.spendCache.clear()
              logLine({ event: 'prefs', couponExclude: doc.prefs.couponExclude, budget: doc.prefs.budget, layout: doc.prefs.layout, schedule: doc.prefs.schedule, providerMap: doc.prefs.providerMap, usageStart: doc.prefs.usageStart, excludeProviders: doc.prefs.excludeProviders, usageCloudDefault: doc.prefs.usageCloudDefault, usageMerge: doc.prefs.usageMerge })
              state.usageCache = null
              json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
              return
            }

            if (action === 'provider-map') {
              /* 把某个 provider 归为阿里云，或传 cloud:null 取消归档。其它云厂商不再内置归属。 */
              const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
              if (!provider) { json(res, 200, { ok: false, error: '需要 provider' }); return }
              if (provider.length > 80) { json(res, 200, { ok: false, error: 'provider 过长' }); return }
              const cloud = body.cloud === null || body.cloud === '' ? null : body.cloud
              if (cloud !== null && cloud !== 'aliyun') { json(res, 200, { ok: false, error: 'cloud 只能是 aliyun' }); return }
              const cur = doc.prefs && typeof doc.prefs === 'object' ? doc.prefs : {}
              const map = normProviderMap(cur.providerMap)
              if (cloud === null) delete map[provider]
              else map[provider] = cloud
              doc.prefs = { ...cur, providerMap: normProviderMap(map) }
              persist()
              logLine({ event: 'provider-map', provider, cloud })
              json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
              return
            }

            if (action === 'usage-import') {
              /* 导入另一台电脑导出的用量快照（JSON）。 */
              const check = validateSnapshot(body.snapshot)
              if (!check.ok) { json(res, 200, { ok: false, error: '导入失败：' + check.error }); return }
              const doc = loadImports()
              const out = addImport(doc, check.snapshot)
              if (!out.ok) { json(res, 200, { ok: false, error: out.error }); return }
              saveImports(doc)
              logLine({ event: 'usage-import', machine: out.item.machine, calls: out.item.totals.calls, tokens: out.item.totals.totalTokens })
              json(res, 200, { ok: true, settings: await settingsPayload(ctx), imported: { machine: out.item.machine, generatedAt: out.item.generatedAt } })
              return
            }

            if (action === 'usage-import-remove') {
              const doc = loadImports()
              const out = removeImport(doc, body.machine)
              if (!out.ok) { json(res, 200, { ok: false, error: out.error }); return }
              saveImports(doc)
              logLine({ event: 'usage-import-remove', machine: String(body.machine || '') })
              json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
              return
            }

            if (action === 'holiday-parse') {
              /* 只解析、不落盘：年份可留空，从通知标题自动识别；填了但与正文不一致时以正文为准。 */
              const out = extractDates(body.text, body.year)
              json(res, 200, {
                ok: true,
                year: out.year,
                detectedYear: out.detectedYear,
                requestedYear: out.requestedYear,
                yearSource: out.yearSource,
                yearCorrected: out.yearCorrected,
                days: out.days,
                count: out.days.length,
                warnings: out.warnings,
              })
              return
            }

            if (action === 'holiday-import') {
              /* 写外部年度节假日表（按年覆盖内置表）。年份以通知标题为准；dates 是弹窗预览确认过的日期。 */
              const parsed = extractDates(body.text || '', body.year)
              const year = parsed.year
              if (!year) {
                json(res, 200, { ok: false, error: parsed.warnings[0] || '请填写年份或粘贴带年份标题的通知' })
                return
              }
              const days = Array.isArray(body.dates) && body.dates.length ? normDays(year, body.dates) : parsed.days
              if (!days.length) {
                json(res, 200, { ok: false, error: '没有识别到 ' + year + ' 年的有效放假日：' + (parsed.warnings[0] || '请检查通知原文') })
                return
              }
              const hdoc = loadHolidayDoc()
              const out = setYear(hdoc, year, {
                days,
                source: typeof body.source === 'string' ? body.source : '手动导入',
                docNo: typeof body.docNo === 'string' ? body.docNo : '',
                confirmed: body.confirmed !== false,
                fetchedAt: new Date().toISOString(),
                note: typeof body.note === 'string' ? body.note : '',
              })
              if (!out.ok) { json(res, 200, { ok: false, error: out.error }); return }
              saveHolidayDoc(hdoc)
              state.cache.clear()
              logLine({ event: 'holiday-import', year, days: out.entry.days.length, source: out.entry.source })
              json(res, 200, { ok: true, year, count: out.entry.days.length, days: out.entry.days, warnings: parsed.warnings, settings: await settingsPayload(ctx) })
              return
            }

            if (action === 'holiday-remove') {
              const hdoc = loadHolidayDoc()
              const out = removeYear(hdoc, Number(body.year))
              if (!out.ok) { json(res, 200, { ok: false, error: out.error }); return }
              saveHolidayDoc(hdoc)
              state.cache.clear()
              logLine({ event: 'holiday-remove', year: Number(body.year) })
              json(res, 200, { ok: true, settings: await settingsPayload(ctx) })
              return
            }

          if (action === 'save-legacy') {
            /* 旧版单输入框兼容：直接改当前账号的 AK/SK。 */
            const acc = activeAccount(doc)
            if (!acc) { json(res, 200, { ok: false, error: '请先添加一个账号' }); return }
            const ak = akIn || (await resolveSecret(ctx, acc.akRef))
            const sk = skIn || (await resolveSecret(ctx, acc.skRef))
            if (!ak || !sk) { json(res, 200, { ok: false, error: 'AK 与 SK 都必须填写（或已存在）' }); return }
            const probe = await probeNew(ak, sk)
            if (!probe.ok) { json(res, 200, { ok: false, error: probe.error }); return }
            try {
              if (akIn) await ctx.credentials.set(acc.akRef, akIn)
              if (skIn) await ctx.credentials.set(acc.skRef, skIn)
            } catch (err) {
              json(res, 200, { ok: false, error: '写入凭据失败：' + String((err && err.message) || err) })
              return
            }
            updateAccount(doc, acc.id, { akMasked: mask(ak), lastTestAt: new Date().toISOString(), lastTestOk: true })
            persist()
            state.cache.clear()
            logLine({ event: 'settings-saved', account: acc.id })
            json(res, 200, { ok: true, saved: [acc.akRef, acc.skRef], settings: await settingsPayload(ctx) })
            return
          }

          json(res, 200, { ok: false, error: '未知操作：' + (action || '(空)') })
        } catch (err) {
          logLine({ event: 'settings-fail', message: String((err && err.message) || err) })
          json(res, 200, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))

    const flowsCache = new Map()

    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: FLOWS_PATH,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || FLOWS_PATH, 'http://localhost')
          const days = Math.min(RANGE_MAX_DAYS, Math.max(1, Math.trunc(Number(url.searchParams.get('days') || '7')) || 7))
          const dates = dateRange({ days, from: url.searchParams.get('from'), to: url.searchParams.get('to') })
          await hydrateLegacy(ctx)
          const acc = accountOf(url.searchParams)
          if (!acc) {
            logLine({ event: 'flows-miss', reason: 'no-account' })
            json(res, 200, { ok: false, account: null, days: [], items: [], errors: [{ date: '', message: 'NoAccounts' }], currency: 'CNY' })
            return
          }
          const ak = await resolveSecret(ctx, acc.akRef)
          const sk = await resolveSecret(ctx, acc.skRef)
          if (!ak || !sk) {
            logLine({ event: 'flows-miss', reason: 'no-credentials', account: acc.id })
            json(res, 200, { ok: false, account: { id: acc.id, label: acc.label }, days: [], items: [], errors: [{ date: '', message: 'NoCredentials' }], currency: 'CNY' })
            return
          }
          const key = acc.id + '|' + (dates[0] || '') + '~' + (dates[dates.length - 1] || '') + '@' + dayKey(new Date())
          const force = url.searchParams.get('refresh') === '1'
          const hit = flowsCache.get(key)
          if (!force && hit && Date.now() - hit.at < FLOWS_TTL) {
            hit.data.schedule = sched()
            json(res, 200, hit.data)
            return
          }
          const data = await buildFlows({ ak, sk, endpoint: state.endpoint, dates })
          data.account = { id: acc.id, label: acc.label }
          data.schedule = sched()
          flowsCache.set(key, { at: Date.now(), data })
          /* 只留最近 20 个组合，避免无限增长。 */
          if (flowsCache.size > 20) {
            const oldest = Array.from(flowsCache.entries()).sort((a, b) => a[1].at - b[1].at).slice(0, flowsCache.size - 20)
            for (const [k] of oldest) flowsCache.delete(k)
          }
          logLine({ event: 'flows', account: acc.id, days: dates.length, items: data.items.length, errors: data.errors.length })
          json(res, 200, data)
        } catch (err) {
          logLine({ event: 'flows-fail', message: String((err && err.message) || err) })
          json(res, 200, { ok: false, days: [], items: [], errors: [{ date: '', message: String((err && err.message) || err) }], currency: 'CNY' })
        }
      },
    }))

    logLine({ event: 'web-register', route: 'usage' })
    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: USAGE_PATH,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || USAGE_PATH, 'http://localhost')
          const rawDays = url.searchParams.get('days') || 'all'
          let days = 'all'
          if (rawDays !== 'all') {
            const n = Math.trunc(Number(rawDays))
            if (Number.isFinite(n) && n > 0) days = Math.min(3650, n)
          }
          const cloud = url.searchParams.get('cloud') === 'all' ? 'all' : 'aliyun'
          if (url.searchParams.get('snapshot') === '1') {
            /* 导出本机用量快照：只含本机会话统计，不含已导入的其它电脑。
             * 固定为「全历史 + 全部云」口径（与导入合并的前提一致），避免导出仅阿里云/仅最近 N 天的子集后被当成全量相加。 */
            const local = await usagePayload({ days: 'all', force: url.searchParams.get('refresh') === '1', cloud: 'all', merge: false })
            json(res, 200, { ok: true, snapshot: buildSnapshot(local, { machine: machineLabel() }) })
            return
          }
          const payload = await usagePayload({ days, force: url.searchParams.get('refresh') === '1', cloud, full: url.searchParams.get('full') === '1' })
          json(res, 200, payload)
        } catch (err) {
          logLine({ event: 'usage-fail', message: String((err && err.message) || err) })
          let fallback
          try { fallback = aggregateUsage([], [], { days: 'all' }) } catch { fallback = { totals: null, sessions: [], models: [], daily: [] } }
          json(res, 200, { ok: false, code: 'UsageError', error: String((err && err.message) || err), ...fallback })
        }
      },
    }))
    logLine({ event: 'web-registered', route: 'usage' })

    logLine({ event: 'web-register', route: 'pricing' })
    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: PRICING_PATH,
      handler: async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase()
        try {
          if (method === 'GET') {
            json(res, 200, { ok: true, pricing: loadPricing() })
            return
          }
          if (method !== 'POST' && method !== 'PUT') {
            json(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const body = await readBody(req)
          const pricing = savePricing(body && body.models)
          state.usageCache = null
          logLine({ event: 'pricing-save', models: pricing.models.length })
          json(res, 200, { ok: true, pricing })
        } catch (err) {
          logLine({ event: 'pricing-fail', message: String((err && err.message) || err) })
          json(res, 200, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))
    logLine({ event: 'web-register', route: 'models-dev' })
    disposers.push(registerOwnRoute(ctx, {
      kind: 'exact',
      path: MODELS_DEV_PATH,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || MODELS_DEV_PATH, 'http://localhost')
          const force = url.searchParams.get('force') === '1'
          if (!modelsDevInflight) {
            const p = loadModelsDevCatalog({ force }).finally(() => { if (modelsDevInflight === p) modelsDevInflight = null })
            modelsDevInflight = p
          }
          const out = await modelsDevInflight
          logLine({ event: 'models-dev', providers: out.catalog.providerCount, models: out.catalog.modelCount, cached: out.fromCache, stale: out.stale })
          json(res, 200, { ok: true, ...out })
        } catch (err) {
          logLine({ event: 'models-dev-fail', message: String((err && err.message) || err) })
          json(res, 200, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))
    logLine({ event: 'routes-registered', count: disposers.length })
  }

  try {
    if (typeof root.inject === 'function') {
      fiber = root.inject(['webServer', 'credentials'], (ctx) => {
        try { start(ctx) } catch (err) { logLine({ event: 'start-fail', message: String((err && err.stack) || err) }) }
      })
      if (fiber && typeof fiber.then === 'function' && typeof fiber.catch === 'function') {
        fiber.catch((err) => logLine({ event: 'inject-fail', message: String((err && err.message) || err) }))
      }
      /* 用量读取依赖可选的 sessionQuery；单独注入，失败或缺失不影响余额主功能。 */
      queryFiber = root.inject(['sessionQuery'], (ctx) => { state.queryCtx = ctx })
      if (queryFiber && typeof queryFiber.then === 'function' && typeof queryFiber.catch === 'function') {
        queryFiber.catch((err) => logLine({ event: 'inject-query-fail', message: String((err && err.message) || err) }))
      }
    }
  } catch (err) {
    logLine({ event: 'inject-fail', message: String((err && err.message) || err) })
  }

  const cleanup = () => {
    for (const dispose of disposers.splice(0)) {
      try { if (typeof dispose === 'function') dispose() } catch { /* 忽略 */ }
    }
    try { if (fiber && typeof fiber.dispose === 'function') fiber.dispose() } catch { /* 忽略 */ }
    try { if (queryFiber && typeof queryFiber.dispose === 'function') queryFiber.dispose() } catch { /* 忽略 */ }
    if (globalThis[PLUGIN_CLEANUP] === cleanup) {
      try { delete globalThis[PLUGIN_CLEANUP] } catch { /* 忽略 */ }
    }
  }
  globalThis[PLUGIN_CLEANUP] = cleanup
  return cleanup
}

/**
 * 阿里云 BSS OpenAPI 只读查询 —— 自带实现，不依赖任何第三方插件。
 *
 * 签名：ACS3-HMAC-SHA256（Authorization 头 + 参数走 query string）。
 * 只用 Node 内置 fetch / crypto，零依赖。
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'

const BSS_VERSION = '2017-12-14'

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** RFC3986 百分号编码（阿里云签名要求，比 encodeURIComponent 多转义 !'()*）。 */
function encode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

/**
 * 调一次 BSS OpenAPI。
 * @param {object} options
 * @param {string} options.action 例如 QueryAccountBalance
 * @param {Record<string, string|number>} [options.params] 业务参数
 * @param {string} options.ak
 * @param {string} options.sk
 * @param {string} [options.endpoint] 默认 business.aliyuncs.com
 * @param {string} [options.token] STS 临时凭证用
 * @returns {Promise<{ok: true, data: any} | {ok: false, code: string, message: string, status?: number}>}
 */
export async function callBss({ action, params = {}, ak, sk, endpoint = 'business.aliyuncs.com', token, version = BSS_VERSION, timeoutMs = 15000 }) {
  if (!ak || !sk) return { ok: false, code: 'NoCredentials', message: '缺少 AccessKey ID / Secret' }

  const query = { Action: action, Version: version, Format: 'JSON', ...params }
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((key) => encode(key) + '=' + encode(query[key]))
    .join('&')

  const host = String(endpoint).trim()
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const nonce = randomUUID()
  const bodyHash = sha256Hex('')

  const headers = {
    host,
    'x-acs-action': action,
    'x-acs-version': version,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-content-sha256': bodyHash,
  }
  if (token) headers['x-acs-security-token'] = token

  const names = Object.keys(headers).sort()
  const canonicalHeaders = names.map((name) => name + ':' + headers[name] + '\n').join('')
  const signedHeaders = names.join(';')
  const canonicalRequest = ['POST', '/', canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join('\n')
  const stringToSign = 'ACS3-HMAC-SHA256\n' + sha256Hex(canonicalRequest)
  const signature = createHmac('sha256', sk).update(stringToSign, 'utf8').digest('hex')

  const sendHeaders = {
    'x-acs-action': action,
    'x-acs-version': version,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-content-sha256': bodyHash,
    authorization: `ACS3-HMAC-SHA256 Credential=${ak},SignedHeaders=${signedHeaders},Signature=${signature}`,
    accept: 'application/json',
  }
  if (token) sendHeaders['x-acs-security-token'] = token

  let res
  try {
    res = await fetch(`https://${host}/?${canonicalQuery}`, {
      method: 'POST',
      headers: sendHeaders,
      body: '',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { ok: false, code: 'Network', message: String((err && err.message) || err) }
  }

  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON 响应 */ }

  if (!res.ok) {
    const code = (json && (json.Code || json.code)) || 'HTTP' + res.status
    const message = (json && (json.Message || json.message)) || text.slice(0, 300) || '请求失败'
    return { ok: false, code: String(code), message: String(message), status: res.status }
  }
    // 阿里云不同接口的成功码不统一（Code=Success / Code=200 / 仅 Success=true / STS 直接给 RequestId），都认。
    const succeeded =
      !!json &&
      (json.Success === true ||
        json.Code === 'Success' ||
        json.Code === '200' ||
        (!json.Code && !json.Error && !!json.RequestId))
  if (!succeeded) {
    return { ok: false, code: String((json && json.Code) || 'BadResponse'), message: String((json && json.Message) || text.slice(0, 300)) }
  }
  return { ok: true, data: json }
}

const RAM_VERSION = '2015-05-01'
  const STS_VERSION = '2015-04-01'

  /**
   * 用 STS GetCallerIdentity 识别身份：任何有效 AK 都允许调用，不需要 RAM 读权限。
   * Arn 形如 acs:ram::<账号ID>:user/<RAM用户名>，可以拿到账号 ID 和 RAM 用户名。
   */
  export async function queryCallerIdentity({ ak, sk }) {
    const res = await callBss({ action: 'GetCallerIdentity', ak, sk, endpoint: 'sts.aliyuncs.com', version: STS_VERSION })
    const d = (res.ok && res.data && (res.data.Data || res.data)) || null
    if (!d) return { ok: false, code: res.code, message: res.message, accountId: '', userName: '', arn: '' }
    const arn = String(d.Arn || '')
    const m = /^acs:ram::(\d+):(.*)$/.exec(arn)
    const rest = (m && m[2]) || ''
    const userName = /^user\//.test(rest) ? rest.slice(5) : rest && !/^role\//.test(rest) ? rest : ''
    return {
      ok: true,
      accountId: String(d.AccountId || (m && m[1]) || ''),
      userName,
      arn,
      identityType: String(d.IdentityType || ''),
    }
  }

/**
 * 识别这对 AK 属于哪个阿里云账号 / 哪个 RAM 用户（RAM OpenAPI，只读）。
 * 失败不影响主流程，只是拿不到友好名称。
 */
  export async function queryAccountIdentity({ ak, sk, endpoint = 'ram.aliyuncs.com' }) {
    const [caller, alias, user] = await Promise.all([
      queryCallerIdentity({ ak, sk }),
      callBss({ action: 'GetAccountAlias', ak, sk, endpoint, version: RAM_VERSION }),
      callBss({ action: 'GetUser', ak, sk, endpoint, version: RAM_VERSION }),
    ])
  const pick = (res, path) => {
    if (!res.ok || !res.data) return ''
    let cur = res.data
    for (const key of path) {
      if (cur === null || cur === undefined) return ''
      cur = cur[key]
    }
    return cur === null || cur === undefined ? '' : String(cur)
  }
    const aliasText = pick(alias, ['AccountAlias']) || pick(alias, ['Data', 'AccountAlias'])
    const userName = pick(user, ['User', 'UserName']) || pick(user, ['Data', 'User', 'UserName']) || (caller.ok ? caller.userName : '')
    const userId = pick(user, ['User', 'UserId']) || pick(user, ['Data', 'User', 'UserId'])
    const errors = []
    if (!alias.ok) errors.push({ scope: 'alias', code: alias.code, message: alias.message })
    if (!user.ok) errors.push({ scope: 'user', code: user.code, message: user.message })
    /* 只读 BSS 权限的 RAM 用户调不通 RAM 接口，用 STS 拿账号 ID；STS 也不通时退而从报错里抠。 */
    let accountId = (caller.ok && caller.accountId) || ''
    for (const e of errors) {
      if (accountId) break
      const m = /acs:ram:[^:]*:(\d{6,}):/.exec(String(e.message || ''))
      if (m) { accountId = m[1]; break }
    }
    return { ok: alias.ok || user.ok || caller.ok, alias: aliasText, userName, userId, accountId, errors }
  }

/**
 * 余额 + 代金券汇总（并发两个只读接口，任一失败不影响另一个）。
 */
/**
 * 代金券分类：QueryCashCoupons 没有“券类型”字段，只能按 Description / ApplicableProducts 文本归类。
 * 类别对齐阿里云费用与成本中心「卡券」页的券类型筛选：代金券 / 满减券 / 折扣券。
 * 「学生券（云工开物）」不是类型，而是给代金券打的标签。
 */
export const COUPON_CATEGORIES = [
  { key: 'voucher', label: '代金券' },
  { key: 'fulldiscount', label: '满减券' },
  { key: 'discount', label: '折扣券' },
]

export const COUPON_CATEGORY_KEYS = COUPON_CATEGORIES.map((c) => c.key)

const RE_FULL_DISCOUNT = /满\s*\d+(?:\.\d+)?\s*(?:元|块)?\s*减\s*\d+|满减/
const RE_PERCENT_DISCOUNT = /折扣|\d+(?:\.\d+)?\s*折(?!扣)/
const RE_STUDENT = /云工开物|高校|学生|用云支持计划/

/** 券类型（代金券/满减券/折扣券），规则顺序：满减 → 折扣 → 其余按代金券。 */
export function classifyCoupon(row) {
  const text = [row && row.name, row && row.products].filter(Boolean).join(' ')
  if (RE_FULL_DISCOUNT.test(text)) return 'fulldiscount'
  if (RE_PERCENT_DISCOUNT.test(text)) return 'discount'
  return 'voucher'
}

/** 学生券标签（云工开物/高校用云支持计划），只用于打标与快捷筛选。 */
export function isStudentCoupon(row) {
  const text = [row && row.name, row && row.products].filter(Boolean).join(' ')
  return RE_STUDENT.test(text)
}

export function couponCategoryLabel(key) {
  const hit = COUPON_CATEGORIES.find((c) => c.key === key)
  return hit ? hit.label : '其他'
}

/** QueryCashCoupons 单页最多 50 张，按 TotalCount 翻页取全（最多 20 页 = 1000 张）。 */
const COUPON_PAGE_SIZE = 50
const COUPON_MAX_PAGES = 20

export async function fetchAllCoupons({ ak, sk, endpoint, call }) {
  const run = typeof call === 'function' ? call : callBss
  const all = []
  let total = 0
  let okResult = null
  let failResult = null
  let pages = 0
  let complete = false
  let nextToken = ''
  for (let page = 1; page <= COUPON_MAX_PAGES; page += 1) {
    const result = await run({
      action: 'QueryCashCoupons',
      params: { Status: 'Available', PageNum: String(page), PageSize: String(COUPON_PAGE_SIZE) },
      ak,
      sk,
      endpoint,
    })
    if (!result.ok) { failResult = result; break }
    pages = page
    if (!okResult) okResult = result
    const data = (result.data && result.data.Data) || {}
    const list = data.CashCoupon || (data.CashCoupons && data.CashCoupons.CashCoupon) || []
    const rows = Array.isArray(list) ? list : []
    total = Number(data.TotalCount) || total
    nextToken = data.NextToken ? String(data.NextToken) : ''
    for (const r of rows) all.push(r)
    if (rows.length === 0) { complete = true; break }
    if (total > 0 && all.length >= total) { complete = true; break }
    if (!total && rows.length < COUPON_PAGE_SIZE) { complete = true; break }
  }
  /* 首页成功但后面某页失败：仍用已取到的数据，只把错误记下来，别让整页挂掉。 */
  if (!okResult) {
    return { result: failResult || { ok: false, code: 'Empty', message: '代金券没有返回数据' }, pages, count: 0, total: 0, partialError: null }
  }
  const base = (okResult.data && okResult.data.Data) || {}
  const result = {
    ...okResult,
    data: { ...(okResult.data || {}), Data: { ...base, CashCoupon: all, TotalCount: total || all.length } },
  }
  let partialError = null
  if (failResult) {
    partialError = { code: failResult.code, message: failResult.message }
  } else if (!complete) {
    /* 跑满页数上限仍有 NextToken 或已取条数不足 TotalCount：显式告警，不把截断结果当完整。 */
    const more = nextToken || (total > 0 && all.length < total)
    if (more || total === 0) {
      partialError = {
        code: 'COUPON_TRUNCATED',
        message: `代金券超过 ${COUPON_MAX_PAGES} 页上限，已取 ${all.length}${total ? '/' + total : ''} 张，结果可能不完整`,
      }
    }
  }
  return { result, pages, count: all.length, total: total || all.length, partialError }
}

export async function queryOverview({ ak, sk, endpoint, call }) {
  const run = typeof call === 'function' ? call : callBss
  const [balance, couponPage] = await Promise.all([
    run({ action: 'QueryAccountBalance', ak, sk, endpoint }),
    fetchAllCoupons({ ak, sk, endpoint, call: run }),
  ])
  const coupons = couponPage.result

  const errors = []
  if (!balance.ok) errors.push({ scope: 'balance', code: balance.code, message: balance.message })
  if (!coupons.ok) errors.push({ scope: 'coupons', code: coupons.code, message: coupons.message })
  /* 首页成功但后续页失败/跑满页数上限：已取数据仍返回，但把不完整告警一并带给前端。 */
  if (couponPage.partialError) errors.push({ scope: 'coupons', code: couponPage.partialError.code, message: couponPage.partialError.message })

  const num = (value) => {
    const n = Number(String(value === undefined || value === null ? '0' : value).replace(/,/g, ''))
    return Number.isFinite(n) ? n : 0
  }

  const balanceData = (balance.ok && balance.data && balance.data.Data) || {}
  const cash = num(balanceData.AvailableCashAmount)
  const credit = num(balanceData.CreditAmount)
  const available = num(balanceData.AvailableAmount)

  const couponData = (coupons.ok && coupons.data && coupons.data.Data) || {}
  const list = couponData.CashCoupon || (couponData.CashCoupons && couponData.CashCoupons.CashCoupon) || []
  const rows = Array.isArray(list) ? list : []
  const normalize = (item) => ({
    name: String(item.Description || item.CashCouponNo || ''),
    no: String(item.CashCouponNo || ''),
    nominal: num(item.NominalValue),
    balance: num(item.Balance),
    status: String(item.Status || ''),
    expiry: item.ExpiryTime || null,
    effective: item.EffectiveTime || null,
    products: String(item.ApplicableProducts || ''),
  })
  const couponRows = rows.map((item) => {
    const row = normalize(item)
    row.category = classifyCoupon(row)
    row.student = isStudentCoupon(row)
    return row
  })
  const couponTotal = couponRows.reduce((sum, row) => sum + row.balance, 0)
  const couponNominal = couponRows.reduce((sum, row) => sum + row.nominal, 0)
  const couponGroups = COUPON_CATEGORIES.map((c) => {
    const mine = couponRows.filter((row) => row.category === c.key)
    return {
      key: c.key,
      label: c.label,
      count: mine.length,
      balance: mine.reduce((sum, row) => sum + row.balance, 0),
      nominal: mine.reduce((sum, row) => sum + row.nominal, 0),
    }
  })

  return {
    currency: balanceData.Currency || 'CNY',
    cash,
    credit,
    available,
      couponCount: couponRows.length,
      couponTotal,
      couponNominal,
      couponGroups,
      coupons: couponRows,
    total: cash + credit + couponTotal,
    errors,
    partialError: couponPage.partialError || null,
    ok: errors.length === 0,
  }
}

/**
 * 阿里云「按天账单」缓存：DescribeInstanceBill(Granularity=DAILY) 的结果落盘，
 * 用作「本机会话估算」的校准基准。
 *
 * 要点：
 *   - 账单 T+1 出账，今天没有账单；出账后某一天的金额不再变化，可以永久缓存（final）。
 *   - 截断（页数上限）或空结果不标 final：截断保留已取部分下次继续补，空结果带 retryAt 退避重试。
 *   - 同一阿里云账号下的多个 RAM 用户看到的是同一份账单，所以按 accountId 去重存储。
 *   - 只统计百炼（ProductCode=sfm）按 token 计费的行。
 *
 * 文件：$DSH_HOME/.dsh-aliyun-credit-bill-daily.json
 * 结构：{ v: 1, days: { '<accountId>|<YYYY-MM-DD>': { date, accountId, tokens, gross, cash, coupon, rows, final, truncated, emptyCount, retryAt, fetchedAt } } }
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const BILL_FILE = '.dsh-aliyun-credit-bill-daily.json'
export const BILL_KEEP_DAYS = 400
export const TOKEN_PRODUCT_CODE = 'sfm'

export function billCachePath(home) {
  const h = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(h, BILL_FILE)
}

function emptyDoc() {
  return { v: 1, updatedAt: null, days: {} }
}

export function keyOf(accountId, date) {
  return String(accountId || 'unknown') + '|' + String(date || '')
}

/**
 * 把 DescribeInstanceBill 的一页数据汇总成 { tokens, gross, cash, coupon }。
 * tokens 以「个」为单位（账单里 Usage 的单位是千 tokens，这里乘 1000）。
 */
export function summarizeBillItems(items) {
  let tokens = 0
  let gross = 0
  let cash = 0
  let coupon = 0
  for (const it of Array.isArray(items) ? items : []) {
    const tt = String((it && it.TokenType) || '')
    const code = String((it && it.ProductCode) || '')
    if (code !== TOKEN_PRODUCT_CODE && !/token_(peak|offpeak)$/i.test(tt)) continue
    tokens += (Number(it.Usage) || 0) * 1000
    gross += Number(it.PretaxGrossAmount) || 0
    cash += Number(it.PretaxAmount) || 0
    coupon += Number(it.DeductedByCashCoupons) || 0
  }
  return {
    tokens: Math.round(tokens),
    gross: Math.round(gross * 1e6) / 1e6,
    cash: Math.round(cash * 1e6) / 1e6,
    coupon: Math.round(coupon * 1e6) / 1e6,
  }
}

export function loadBillCache(home) {
  const p = billCachePath(home)
  if (!existsSync(p)) return emptyDoc()
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    if (!doc || typeof doc !== 'object' || !doc.days || typeof doc.days !== 'object') return emptyDoc()
    const out = emptyDoc()
    out.updatedAt = doc.updatedAt || null
    for (const [k, v] of Object.entries(doc.days)) {
      if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(String(v.date || ''))) continue
      out.days[k] = {
        date: v.date,
        accountId: String(v.accountId || ''),
        tokens: Math.max(0, Math.round(Number(v.tokens) || 0)),
        gross: Number(v.gross) || 0,
        cash: Number(v.cash) || 0,
        coupon: Number(v.coupon) || 0,
        rows: Math.max(0, Math.round(Number(v.rows) || 0)),
        final: v.final === true,
        truncated: v.truncated === true,
        emptyCount: Math.max(0, Math.round(Number(v.emptyCount) || 0)),
        retryAt: Number.isFinite(Number(v.retryAt)) && Number(v.retryAt) > 0 ? Number(v.retryAt) : null,
        fetchedAt: v.fetchedAt || null,
      }
    }
    return out
  } catch {
    return emptyDoc()
  }
}

export function saveBillCache(doc, home) {
  const p = billCachePath(home)
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(doc), 'utf8')
    return true
  } catch {
    return false
  }
}

export function pruneBills(doc, keep = BILL_KEEP_DAYS) {
  if (!doc || !doc.days) return 0
  const keys = Object.keys(doc.days).sort((a, b) => (doc.days[a].date < doc.days[b].date ? -1 : 1))
  const excess = keys.length - keep
  if (excess <= 0) return 0
  for (const k of keys.slice(0, excess)) delete doc.days[k]
  return excess
}

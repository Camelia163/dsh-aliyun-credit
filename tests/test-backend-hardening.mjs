/**
 * 后端加固回归测试（全离线：临时 DSH_HOME + 假凭据 + fetch 桩，不访问任何真实阿里云接口）：
 *   1) 代金券分页部分失败 / 页数上限截断：告警进入 errors 且已取数据保留
 *   2) 预算花费部分失败：标 partial、budgetStatus 标 partial、绝不写 spendCache
 *   3) 账单截断告警；空账单不 final 且退避重试；完整日 final 不再请求
 *   4) 非法日历日期守卫（usageStart 不落盘、/usage 不崩）；dateRange 不物化超长区间
 *   5) 快照回填只在本次范围内且分项自洽；导入快照仅在 days=all & cloud=all 且非 full 时合并
 *   6) 插件路由同源 / Content-Type 防护
 * 用法：node tests/test-backend-hardening.mjs
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dac-hardening-'))
delete process.env.ALIYUN_BILLING_AK
delete process.env.ALIYUN_BILLING_SK
const HOME = process.env.DSH_HOME

const results = []
function check(name, ok, extra) {
  results.push({ name, ok: !!ok })
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (!ok && extra ? ' -> ' + extra : ''))
}

const bss = await import('../lib/bss.js')
const accountsLib = await import('../lib/accounts.js')
const snapLib = await import('../lib/usage-snapshot.js')
const mergeLib = await import('../lib/merge-usage.js')
const mod = await import('../index.js')

const ACCOUNTS_FILE = join(HOME, '.dsh-aliyun-credit-accounts.json')
const BILL_FILE = join(HOME, '.dsh-aliyun-credit-bill-daily.json')
const installedAt = Date.parse('2026-12-01T10:00:00+08:00')

function writeAccounts(prefs = {}) {
  writeFileSync(ACCOUNTS_FILE, JSON.stringify({
    version: 1,
    activeId: 'default',
    accounts: [{ id: 'default', label: '测试账号', alias: 'tester', autoLabel: false, akRef: 'T_AK', skRef: 'T_SK', accountId: '9999' }],
    prefs,
    installedAt,
  }), 'utf8')
}
function writeBillCache(days = {}) {
  writeFileSync(BILL_FILE, JSON.stringify({ v: 1, updatedAt: null, days }), 'utf8')
}
function readAccountsFile() { return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8')) }
function readBillFile() { return JSON.parse(readFileSync(BILL_FILE, 'utf8')) }

writeAccounts({})
writeBillCache({})

/* ---------- 路由驱动（参考 tests/test-usage-route.mjs 的轻量桩） ---------- */
const values = new Map([['T_AK', 'ak-for-test'], ['T_SK', 'sk-for-test']])
const credentials = {
  async resolve(ref) { return values.has(ref) ? { value: values.get(ref) } : null },
  async set() {},
}
function makeCtx(routesMap) {
  const webServer = {
    register({ path, handler }) { routesMap.set(path, handler); return () => routesMap.delete(path) },
  }
  const sessionQuery = {
    async listSessions() { return sessions.map((s) => ({ header: s.session })) },
    async readSession(id) { return sessions.find((s) => s.session.id === id) },
  }
  const ctx = {
    credentials,
    webServer,
    sessionQuery,
    get(name) { return name === 'credentials' ? credentials : name === 'sessionQuery' ? sessionQuery : null },
    effect() { return () => {} },
  }
  return ctx
}

function makeClient(routesMap) {
  function call(path, { method = 'GET', body = null, headers } = {}) {
    const handler = routesMap.get(path.split('?')[0])
    if (!handler) throw new Error('route not registered: ' + path)
    const h = headers === undefined
      ? { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'content-type': 'application/json' }
      : headers
    return new Promise((resolve, reject) => {
      const chunks = []
      const req = {
        method,
        url: path,
        headers: h,
        on(ev, fn) {
          if (ev === 'data' && body !== null) { const b = Buffer.from(JSON.stringify(body)); setTimeout(() => fn(b), 0) }
          else if (ev === 'end') setTimeout(fn, 1)
          else if (ev === 'error') { /* noop */ }
        },
      }
      const res = {
        statusCode: 0,
        headers: {},
        setHeader(k, v) { this.headers[k] = v },
        writeHead(code, hdrs) { this.statusCode = code; Object.assign(this.headers, hdrs || {}) },
        write(s) { chunks.push(Buffer.from(s)) },
        end(s) { if (s) chunks.push(Buffer.from(s)); resolve({ status: this.statusCode || 200, body: Buffer.concat(chunks).toString('utf8') }) },
      }
      Promise.resolve(handler(req, res)).catch(reject)
    })
  }
  const getJson = async (p, opts) => JSON.parse((await call(p, opts)).body)
  return { call, getJson }
}

/* ---------- 离线 fetch 桩：按 Action 分发，所有请求都被拦截 ---------- */
let fetchHandler = async () => ({ Success: true, Data: {} })
let fetchLog = []
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url))
  const action = u.searchParams.get('Action') || (opts.headers && opts.headers['x-acs-action']) || ''
  const params = Object.fromEntries(u.searchParams.entries())
  fetchLog.push({ action, params })
  const out = await fetchHandler({ action, params })
  if (out && out.throw) throw new Error(out.throw)
  const status = out && out.status ? out.status : 200
  const body = out && out.body !== undefined ? out.body : out
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) }
}
function billFetchLog() { return fetchLog.filter((e) => e.action === 'DescribeInstanceBill') }

/* ---------- 会话桩 ---------- */
const t18 = Date.parse('2026-12-18T12:00:00+08:00')
const t19 = Date.parse('2026-12-19T20:00:00+08:00')
function mkSession(id, time, c) {
  return {
    session: { id, title: id, cwd: 'D:\\aliyun', createdAt: time, origin: 'user', delegationDepth: 0 },
    events: [{
      type: 'assistant/message',
      seq: 1,
      time,
      data: {
        usage: { inputTokens: c.input, cacheReadTokens: c.cacheRead || 0, outputTokens: c.output, cacheWriteTokens: 0, reasoningTokens: 0 },
        message: { source: { provider: c.provider || 'aliyun', model: c.model || 'deepseek-v4.1-flash-1214' } },
      },
    }],
  }
}
let sessions = []

const routes = new Map()
const ctx = makeCtx(routes)
const cleanup = mod.apply({ inject: (names, fn) => { fn(ctx); return { dispose() {} } }, get: ctx.get }, {})
const { call, getJson } = makeClient(routes)

/* ====================================================================== */
console.log('[1] 代金券分页：部分失败 / 页数上限截断都要告警，已取数据保留')
const balanceOk = { Success: true, Data: { AvailableCashAmount: '100', CreditAmount: '0', AvailableAmount: '100', Currency: 'CNY' } }
function couponRow(i) {
  return { CashCouponNo: 'c' + i, Description: '代金券' + i, NominalValue: '10', Balance: '5', Status: 'Available', ApplicableProducts: 'ECS' }
}
function fakeCouponCall({ pages, failPage = 0 }) {
  const total = pages.reduce((n, p) => n + p.length, 0)
  return async ({ action, params }) => {
    if (action === 'QueryAccountBalance') return { ok: true, data: balanceOk }
    const page = Number(params.PageNum)
    if (failPage && page === failPage) return { ok: false, code: 'Forbidden.RAM', message: 'denied' }
    const rows = pages[page - 1] || []
    return {
      ok: true,
      data: { Success: true, Data: { CashCoupon: rows, TotalCount: total, ...(page < pages.length ? { NextToken: 'tok-' + page } : {}) } },
    }
  }
}

{
  const rows = [couponRow(1), couponRow(2), couponRow(3), couponRow(4)]
  const res = await bss.queryOverview({ ak: 'a', sk: 's', call: fakeCouponCall({ pages: [rows.slice(0, 2), rows.slice(2)], failPage: 2 }) })
  check('后续页失败：已取 2 张券仍返回且余额正常', res.coupons.length === 2 && res.couponCount === 2 && res.cash === 100, JSON.stringify({ n: res.coupons.length, cash: res.cash }))
  check('后续页失败：errors 含 {scope:coupons, code:Forbidden.RAM}', res.errors.length === 1 && res.errors[0].scope === 'coupons' && res.errors[0].code === 'Forbidden.RAM', JSON.stringify(res.errors))
  check('后续页失败：partialError 原样返回', res.partialError && res.partialError.code === 'Forbidden.RAM' && res.partialError.message === 'denied', JSON.stringify(res.partialError))
  check('后续页失败：ok=false 表示不完整', res.ok === false)
}

{
  const many = Array.from({ length: 21 }, (_, i) => Array.from({ length: 50 }, (_, j) => couponRow(i * 50 + j + 1)))
  const pageRes = await bss.fetchAllCoupons({ ak: 'a', sk: 's', call: fakeCouponCall({ pages: many }) })
  check('跑满 20 页仍有剩余：取 1000 张、记 20 页', pageRes.count === 1000 && pageRes.total === 1050 && pageRes.pages === 20, JSON.stringify({ c: pageRes.count, t: pageRes.total, p: pageRes.pages }))
  check('跑满 20 页仍有剩余：partialError.code=COUPON_TRUNCATED', pageRes.partialError && pageRes.partialError.code === 'COUPON_TRUNCATED', JSON.stringify(pageRes.partialError))
  const ov = await bss.queryOverview({ ak: 'a', sk: 's', call: fakeCouponCall({ pages: many }) })
  check('截断时 queryOverview.errors 含 scope=coupons / COUPON_TRUNCATED 且 partialError 返回', ov.ok === false && ov.errors.some((e) => e.scope === 'coupons' && e.code === 'COUPON_TRUNCATED') && ov.partialError && ov.partialError.code === 'COUPON_TRUNCATED' && ov.coupons.length === 1000, JSON.stringify({ e: ov.errors, p: ov.partialError, n: ov.coupons.length }))
}

{
  const exact = Array.from({ length: 20 }, (_, i) => Array.from({ length: 50 }, (_, j) => couponRow(i * 50 + j + 1)))
  const pageRes = await bss.fetchAllCoupons({ ak: 'a', sk: 's', call: fakeCouponCall({ pages: exact }) })
  check('刚好 20 页 1000 张取全：不告警', pageRes.count === 1000 && pageRes.partialError === null, JSON.stringify(pageRes.partialError))
  const small = await bss.fetchAllCoupons({ ak: 'a', sk: 's', call: fakeCouponCall({ pages: [[couponRow(1), couponRow(2)]] }) })
  check('首页即取全：不告警', small.count === 2 && small.partialError === null, JSON.stringify(small.partialError))
}

{
  const rows = [couponRow(1), couponRow(2), couponRow(3), couponRow(4)]
  fetchLog = []
  fetchHandler = async ({ action, params }) => {
    if (action === 'QueryAccountBalance') return balanceOk
    if (action === 'QueryCashCoupons') {
      if (params.PageNum === '1') return { Success: true, Data: { CashCoupon: rows.slice(0, 2), TotalCount: 4, NextToken: 'p2' } }
      return { status: 403, body: { Code: 'Forbidden.RAM', Message: 'denied' } }
    }
    return { Success: true, Data: {} }
  }
  const res = await call('/dsh-aliyun-credit/overview.json?refresh=1')
  const body = JSON.parse(res.body)
  check('overview 路由：代金券部分失败仍 HTTP 200 且返回 data', res.status === 200 && !!body.data, 'status=' + res.status + ' data=' + JSON.stringify(body.data))
  check('overview 路由：data.ok=false 但余额与已取 2 张券都在', body.ok === false && body.data.ok === false && body.data.cash === 100 && body.data.coupons.length === 2 && body.data.available === 100, JSON.stringify({ ok: body.ok, cash: body.data && body.data.cash, n: body.data && body.data.coupons && body.data.coupons.length, avail: body.data && body.data.available }))
  check('overview 路由：errors 与 data.partialError 都带 COUPON 部分失败信息', body.errors.some((e) => e.scope === 'coupons' && e.code === 'Forbidden.RAM') && body.data.partialError && body.data.partialError.code === 'Forbidden.RAM' && body.partialError && body.partialError.code === 'Forbidden.RAM', JSON.stringify({ e: body.errors, p: body.data && body.data.partialError }))
}

/* ====================================================================== */
console.log('[2] 预算花费：部分日期失败标 partial 且绝不写 spendCache；完整结果才缓存')
{
  const p1 = mod.budgetStatusOf({ day: 0, month: 100 }, { day: 0, month: 21, partial: true })
  const p2 = mod.budgetStatusOf({ day: 0, month: 100 }, { day: 0, month: 21 })
  check('budgetStatusOf partial 时标 partial=true 且保留旧字段', p1 && p1.partial === true && p1.monthOver === false && p1.monthPct === 21 && p1.dayOver === false && p1.dayPct === null, JSON.stringify(p1))
  check('budgetStatusOf 完整数据 partial=false', p2 && p2.partial === false && p2.monthPct === 21, JSON.stringify(p2))
}
{
  const pref = await getJson('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', budget: { day: 0, month: 100 } } })
  check('设置预算阈值 month=100 成功', pref.ok === true && pref.settings.prefs.budget.month === 100, JSON.stringify(pref).slice(0, 200))
  let failDate = '2026-12-15'
  fetchLog = []
  fetchHandler = async ({ action, params }) => {
    if (action !== 'DescribeInstanceBill') return { Success: true, Data: {} }
    if (params.BillingDate === failDate) return { status: 500, body: { Code: 'InternalError', Message: 'boom' } }
    return { Success: true, Data: { Items: [{ PretaxGrossAmount: '1', PretaxAmount: '1', PaymentAmount: '1', ProductName: 'ECS' }] } }
  }
  const o1 = await getJson('/dsh-aliyun-credit/overview.json?refresh=1')
  const D = o1.spend && o1.spend.days
  check('第一次（12-15 失败）：spend.partial=true、errors 保留、month=成功天数', o1.ok === true && o1.spend && o1.spend.partial === true && o1.spend.errors.length === 1 && o1.spend.errors[0].code === 'BILL_ERROR' && o1.spend.month === D - 1 && D >= 22, JSON.stringify({ spend: o1.spend, D }))
  check('第一次：budgetStatus 保留旧字段并标 partial=true', o1.budgetStatus && o1.budgetStatus.partial === true && o1.budgetStatus.monthOver === false && o1.budgetStatus.monthPct === D - 1, JSON.stringify(o1.budgetStatus))
  const afterFirst = billFetchLog().length
  check('第一次：对本月每天各请求一次', afterFirst === D, afterFirst + ' vs ' + D)

  failDate = null
  const o2 = await getJson('/dsh-aliyun-credit/overview.json?refresh=1')
  check('第二次（全部成功）：不沿用 partial 缓存，重算 month=全部天数', o2.spend && o2.spend.partial === false && o2.spend.month === D && o2.spend.errors.length === 0, JSON.stringify(o2.spend && { m: o2.spend.month, p: o2.spend.partial, e: o2.spend.errors }))
  check('第二次：budgetStatus.partial=false', o2.budgetStatus && o2.budgetStatus.partial === false && o2.budgetStatus.monthPct === D, JSON.stringify(o2.budgetStatus))
  const afterSecond = billFetchLog().length
  check('第二次：确实重新请求了全部日期（partial 结果没被缓存）', afterSecond === afterFirst + D, afterSecond + ' vs ' + (afterFirst + D))

  const o3 = await getJson('/dsh-aliyun-credit/overview.json?refresh=1')
  const afterThird = billFetchLog().length
  check('第三次：完整结果命中 spendCache，不再请求账单', o3.spend && o3.spend.month === D && afterThird === afterSecond, afterThird + ' vs ' + afterSecond)
  check('第三次：spend.fetchedAt 与第二次一致（缓存命中）', o3.spend && o3.spend.fetchedAt === o2.spend.fetchedAt, JSON.stringify({ a: o3.spend && o3.spend.fetchedAt, b: o2.spend && o2.spend.fetchedAt }))
}

/* ====================================================================== */
console.log('[3] 账单分页：截断告警；空账单不 final 且退避；完整日 final 不再请求')
{
  fetchLog = []
  fetchHandler = async ({ action, params }) => {
    if (action !== 'DescribeInstanceBill') return { Success: true, Data: {} }
    if (params.BillingDate === '2026-12-17') {
      const Items = Array.from({ length: 300 }, (_, i) => ({ PretaxGrossAmount: '1', PretaxAmount: '1', PaymentAmount: '1', ProductName: 'ECS', InstanceID: 'i-' + i }))
      return { Success: true, Data: { Items, NextToken: 'more-' + (params.NextToken || '0') } }
    }
    return { Success: true, Data: { Items: [{ PretaxGrossAmount: '2', PretaxAmount: '2', PaymentAmount: '2', ProductName: 'ECS' }] } }
  }
  const f = await getJson('/dsh-aliyun-credit/flows.json?from=2026-12-17&to=2026-12-18&refresh=1')
  const pages17 = fetchLog.filter((e) => e.action === 'DescribeInstanceBill' && e.params.BillingDate === '2026-12-17').length
  check('满页带 NextToken：12-17 取满 10 页共 3000 行，12-18 正常 1 行', pages17 === 10 && f.items.length === 3001 && f.items.filter((i) => i.date === '2026-12-17').length === 3000, JSON.stringify({ pages17, n: f.items.length }))
  const err17 = (f.errors || []).filter((e) => e.date === '2026-12-17')
  check('截断日有 {date, scope:bill, code:BILL_TRUNCATED, message} 告警', err17.length === 1 && err17[0].scope === 'bill' && err17[0].code === 'BILL_TRUNCATED' && typeof err17[0].message === 'string' && err17[0].message.includes('10 页'), JSON.stringify(f.errors))
  check('未截断的 12-18 不被告警', !(f.errors || []).some((e) => e.date === '2026-12-18'), JSON.stringify(f.errors))
}

{
  writeBillCache({})
  sessions = [mkSession('s8', t19, { input: 100000, output: 10000 })]
  let billReq = []
  let billMode = 'empty'
  fetchHandler = async ({ action, params }) => {
    if (action !== 'DescribeInstanceBill') return { Success: true, Data: {} }
    billReq.push(params.BillingDate)
    if (billMode === 'empty') return { Success: true, Data: { Items: [] } }
    return {
      Success: true,
      Data: {
        Items: [{
          InstanceID: 'i;x;deepseek-v4.1-flash;input_token_peak',
          Usage: '1000',
          PretaxGrossAmount: '0.5',
          PretaxAmount: '0.5',
          PaymentAmount: '0.5',
          ProductName: 'Model Studio',
          BillingItem: 'Token',
        }],
      },
    }
  }
  const u1 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  check('空 Items：usage 仍 ok=true 且只请求了 12-19', u1.ok === true && billReq.length === 1 && billReq[0] === '2026-12-19', JSON.stringify({ ok: u1.ok, billReq }))
  const b1 = readBillFile()
  const e1 = b1.days['9999|2026-12-19']
  check('空 Items：缓存不标 final，记录 emptyCount=1 与未来 retryAt', !!e1 && e1.final === false && e1.truncated === false && e1.emptyCount === 1 && e1.retryAt > Date.now() && e1.rows === 0, JSON.stringify(e1))
  check('空 Items：保留负缓存条目但账单 tokens 为 0', u1.bills && u1.bills['2026-12-19'] && u1.bills['2026-12-19'].tokens === 0, JSON.stringify(u1.bills))

  const u2 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  check('退避期内再次刷新：不重复请求空账单', u2.ok === true && billReq.length === 1, 'requests=' + billReq.length)

  /* 模拟退避到期 */
  const b2 = readBillFile()
  b2.days['9999|2026-12-19'].retryAt = Date.now() - 1000
  writeFileSync(BILL_FILE, JSON.stringify(b2), 'utf8')
  const u3 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  const e3 = readBillFile().days['9999|2026-12-19']
  check('退避过期后会重试：请求次数 +1', u3.ok === true && billReq.length === 2 && billReq[1] === '2026-12-19', JSON.stringify(billReq))
  check('重试仍为空：emptyCount=2、退避加长（约 20 分钟后重试）且仍不 final', e3.final === false && e3.emptyCount === 2 && e3.retryAt > Date.now() + 15 * 60 * 1000 && e3.retryAt <= Date.now() + 21 * 60 * 1000, JSON.stringify(e3))
}

{
  writeBillCache({})
  const truncReq = []
  let truncMode = 'truncated'
  fetchHandler = async ({ action, params }) => {
    if (action !== 'DescribeInstanceBill') return { Success: true, Data: {} }
    truncReq.push(params)
    if (truncMode === 'truncated') {
      const Items = Array.from({ length: 300 }, () => ({
        InstanceID: 'i;x;deepseek-v4.1-flash;input_token_peak',
        Usage: '1000',
        PretaxGrossAmount: '0.5',
        PretaxAmount: '0.5',
        PaymentAmount: '0.5',
        ProductName: 'Model Studio',
      }))
      return { Success: true, Data: { Items, NextToken: 'next-' + (params.NextToken || '0') } }
    }
    return { Success: true, Data: { Items: [] } }
  }
  const u1 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  const e1 = readBillFile().days['9999|2026-12-19']
  check('usage 账单截断：翻满 10 页保留已取 3000 行，缓存不标 final、下次继续补', u1.ok === true && truncReq.length === 10 && e1 && e1.final === false && e1.truncated === true && e1.rows === 3000 && e1.tokens === 3000000000 && e1.retryAt === null, JSON.stringify({ req: truncReq.length, e: e1 }))
  truncMode = 'empty'
  const u2 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  const e2 = readBillFile().days['9999|2026-12-19']
  check('截断后再遇空 Items：保留已取较大汇总不被冲掉，仍不 final 并进入退避', u2.ok === true && truncReq.length === 11 && e2 && e2.final === false && e2.truncated === false && e2.rows === 3000 && e2.tokens === 3000000000 && e2.emptyCount === 1 && e2.retryAt > Date.now(), JSON.stringify(e2))
}

{
  writeBillCache({})
  const billReq = []
  fetchHandler = async ({ action, params }) => {
    if (action !== 'DescribeInstanceBill') return { Success: true, Data: {} }
    billReq.push(params.BillingDate)
    return {
      Success: true,
      Data: {
        Items: [{
          InstanceID: 'i;x;deepseek-v4.1-flash;input_token_peak',
          Usage: '1000',
          PretaxGrossAmount: '0.5',
          PretaxAmount: '0.5',
          PaymentAmount: '0.5',
          ProductName: 'Model Studio',
          BillingItem: 'Token',
        }],
      },
    }
  }
  const u1 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  const e1 = readBillFile().days['9999|2026-12-19']
  check('有数据且未截断：缓存标 final=true 并记录 tokens/rows', !!e1 && e1.final === true && e1.truncated === false && e1.rows === 1 && e1.tokens === 1000000 && e1.retryAt === null, JSON.stringify(e1))
  check('有数据且未截断：usage.bills 校准出 1,000,000 tokens', u1.ok === true && u1.bills && u1.bills['2026-12-19'] && u1.bills['2026-12-19'].tokens === 1000000, JSON.stringify(u1.bills))
  const n1 = billReq.length
  const u2 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  check('final 日再次刷新：不再请求账单', u2.ok === true && billReq.length === n1, 'before=' + n1 + ' after=' + billReq.length)
}

/* ====================================================================== */
console.log('[4] 日期守卫：非法日历日期不落盘不崩溃；dateRange 不物化超长区间')
{
  const bads = ['2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2026-02-29', '2026-2-3', 'not-a-date']
  check('normUsageStart 拒绝非法日历日期（返回空串）', bads.every((d) => accountsLib.normUsageStart(d) === ''), JSON.stringify(bads.map((d) => [d, accountsLib.normUsageStart(d)])))
  check('normUsageStart 接受真实日期含闰日 2028-02-29', accountsLib.normUsageStart('2028-02-29') === '2028-02-29' && accountsLib.normUsageStart('2026-12-19') === '2026-12-19' && accountsLib.normUsageStart('') === '')
  check('isValidDateKey 对 2026-02-31 / 2026-13-01 返回 false', accountsLib.isValidDateKey('2026-02-31') === false && accountsLib.isValidDateKey('2026-13-01') === false && accountsLib.isValidDateKey('2028-02-29') === true)

  const post = await getJson('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', usageStart: '2026-02-31' } })
  check('POST prefs usageStart=2026-02-31：ok=true 且落盘被清空', post.ok === true && post.settings.prefs.usageStart === '' && readAccountsFile().prefs.usageStart === '', JSON.stringify(post).slice(0, 220))
  const u = await getJson('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun&refresh=1')
  check('随后 /usage 仍 ok=true（不再永久 UsageError）', u.ok === true && !u.code, JSON.stringify({ ok: u.ok, code: u.code, error: u.error }))
  check('/usage 回退自动起点且 usageStartAt 是合法 ISO', u.usageStartAuto === true && u.usageStartAt === new Date(installedAt).toISOString() && !Number.isNaN(Date.parse(u.usageStartAt)), JSON.stringify({ auto: u.usageStartAuto, start: u.usageStart, at: u.usageStartAt }))
}

{
  const today = new Date(2026, 11, 22, 12, 0, 0)
  const huge = mod.dateRange({ from: '0001-01-01', to: '9999-12-31' })
  check('dateRange 超长区间只生成 92 天', Array.isArray(huge) && huge.length === 92, huge && huge.length)
  check('dateRange 超长区间取终点往前 92 天（9999-10-01 .. 9999-12-31）', huge[0] === '9999-10-01' && huge[91] === '9999-12-31' && huge.every((d, i) => i === 0 || d > huge[i - 1]), JSON.stringify([huge[0], huge[91]]))
  const normal = mod.dateRange({ from: '2026-12-01', to: '2026-12-03' })
  check('dateRange 正常短区间含首尾', JSON.stringify(normal) === JSON.stringify(['2026-12-01', '2026-12-02', '2026-12-03']), JSON.stringify(normal))
  const leap = mod.dateRange({ from: '2028-02-28', to: '2028-03-01' })
  check('dateRange 闰年跨 02-29 正确', JSON.stringify(leap) === JSON.stringify(['2028-02-28', '2028-02-29', '2028-03-01']), JSON.stringify(leap))
  const badFrom = mod.dateRange({ days: 7, from: '2026-02-31', to: '2026-03-05', today })
  check('dateRange 非法 from 不被滚成 2026-03-03，安全回退到最近 7 天', badFrom.length === 7 && !badFrom.includes('2026-03-03') && !badFrom.some((d) => d.startsWith('2026-03')) && badFrom[0] === '2026-12-16' && badFrom[6] === '2026-12-22', JSON.stringify(badFrom))
  const badMonth = mod.dateRange({ days: 7, from: '2026-13-01', to: '2026-13-05', today })
  check('dateRange 非法月份 from 同样安全回退', badMonth.length === 7 && badMonth[6] === '2026-12-22' && !badMonth.some((d) => d.startsWith('2026-13')), JSON.stringify(badMonth))
  const reversed = mod.dateRange({ days: 7, from: '2026-12-10', to: '2026-12-01', today })
  check('dateRange from>to 安全回退到按 days', reversed.length === 7 && reversed[6] === '2026-12-22', JSON.stringify(reversed))
}

{
  fetchHandler = async () => ({ Success: true, Data: { Items: [] } })
  fetchLog = []
  const started = Date.now()
  const res = await call('/dsh-aliyun-credit/flows.json?from=0001-01-01&to=9999-12-31&refresh=1')
  const elapsed = Date.now() - started
  const f = JSON.parse(res.body)
  check('flows 路由超长区间：HTTP 200 且只返回 92 天', res.status === 200 && Array.isArray(f.days) && f.days.length === 92 && f.days[0] === '9999-10-01' && f.days[91] === '9999-12-31', JSON.stringify({ status: res.status, n: f.days && f.days.length, first: f.days && f.days[0], last: f.days && f.days[91] }))
  check('flows 路由超长区间：不会物化百万日期（耗时 < 5s）', elapsed < 5000, elapsed + 'ms')
  const res2 = await call('/dsh-aliyun-credit/flows.json?from=2026-02-31&to=2026-03-05&refresh=1')
  const f2 = JSON.parse(res2.body)
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const todayKey = String(now.getFullYear()).padStart(4, '0') + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
  check('flows 路由非法 from：安全回退最近 7 天、不含被滚动的 2026-03-03', res2.status === 200 && f2.days.length === 7 && !f2.days.includes('2026-03-03') && !f2.days.some((d) => d.startsWith('2026-03')) && f2.days[6] === todayKey, JSON.stringify(f2.days))
}

/* ====================================================================== */
console.log('[5] 口径守卫：快照回填限本次范围且分项自洽；导入快照仅全量全云且非 full 合并')
{
  const doc = {
    days: {
      '2026-12-01': { aliyun: { totalTokens: 500, calls: 2, estimatedCost: 0.1 } },
      '2026-12-12': { aliyun: { totalTokens: 600, calls: 3, estimatedCost: 0.1 } },
      '2026-12-17': { aliyun: { totalTokens: 700, calls: 2, estimatedCost: 0.1 } },
      '2026-12-18': { aliyun: { totalTokens: 5000, calls: 9, estimatedCost: 1 } },
      '2026-12-19': { aliyun: { totalTokens: 900, calls: 3, estimatedCost: 0.2 } },
    },
  }
  const localDaily = [
    { date: '2026-12-18', totalTokens: 100, calls: 1, inputTokens: 60, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, estimatedCost: 0.05, peakTokens: 40, offpeakTokens: 60 },
    { date: '2026-12-19', totalTokens: 1000, calls: 4, inputTokens: 400, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 300, reasoningTokens: 0, estimatedCost: 0.5, peakTokens: 100, offpeakTokens: 900 },
  ]
  /* 本次请求范围 12-13..12-19（最近 7 天），统计起点 12-01 */
  const out = snapLib.applyToDaily(localDaily, doc, 'aliyun', '2026-12-01', '2026-12-13', '2026-12-19')
  const dates = out.map((d) => d.date)
  check('days=7：不含范围外快照日 12-01 / 12-12，只含范围内日期', JSON.stringify(dates) === JSON.stringify(['2026-12-17', '2026-12-18', '2026-12-19']), JSON.stringify(dates))
  const d17 = out.find((d) => d.date === '2026-12-17')
  check('范围内仅快照日 12-17：回填 totalTokens/calls 并标 fromSnapshot、breakdownUnavailable', d17 && d17.fromSnapshot === true && d17.totalTokens === 700 && d17.calls === 2 && d17.breakdownUnavailable === true && d17.inputTokens === 0 && d17.cacheReadTokens === 0 && d17.cacheWriteTokens === 0 && d17.outputTokens === 0 && d17.reasoningTokens === 0, JSON.stringify(d17))
  const d18 = out.find((d) => d.date === '2026-12-18')
  const sum18 = d18 ? d18.inputTokens + d18.cacheReadTokens + d18.cacheWriteTokens + d18.outputTokens + d18.reasoningTokens : -1
  check('本地已有日 12-18 被更大快照覆盖：totalTokens=5000、calls=9、旧分项清零且标 breakdownUnavailable', d18 && d18.fromSnapshot === true && d18.totalTokens === 5000 && d18.calls === 9 && sum18 === 0 && d18.breakdownUnavailable === true && d18.localTokens === 100 && d18.snapshotTokens === 5000 && !('peakTokens' in d18) && !('offpeakTokens' in d18), JSON.stringify(d18))
  const d19 = out.find((d) => d.date === '2026-12-19')
  const sum19 = d19 ? d19.inputTokens + d19.cacheReadTokens + d19.cacheWriteTokens + d19.outputTokens + d19.reasoningTokens : -1
  check('本地 token 更大的 12-19 不被快照覆盖：保留本地 1000 tokens、4 calls 与自洽分项（合计 1000）', d19 && !d19.fromSnapshot && d19.totalTokens === 1000 && d19.calls === 4 && sum19 === 1000 && d19.inputTokens === 400 && d19.outputTokens === 300, JSON.stringify(d19))
  check('原 localDaily 未被就地改写', localDaily[1].inputTokens === 400 && localDaily[1].calls === 4)
  const oldOnly = snapLib.applyToDaily([], { days: { '2026-12-01': { aliyun: { totalTokens: 500, calls: 2 } } } }, 'aliyun', '2026-12-01', '2026-12-16', '2026-12-22')
  check('仅范围外有快照且本地无调用：daily 为空', oldOnly.length === 0, JSON.stringify(oldOnly))
}

{
  const base = {
    totals: { calls: 1, totalTokens: 100, estimatedCost: 0.1 },
    daily: [{ date: '2026-12-19', calls: 1, totalTokens: 100, estimatedCost: 0.1 }],
    models: [{ model: 'm', calls: 1, totalTokens: 100, estimatedCost: 0.1 }],
  }
  const partialSnap = {
    machine: 'OLD', range: { days: 7, from: '2026-12-13', to: '2026-12-19' },
    totals: { calls: 5, totalTokens: 500 }, daily: [{ date: '2026-12-19', calls: 5, totalTokens: 500 }], models: [{ model: 'm', calls: 5, totalTokens: 500 }],
  }
  const fullSnap = { ...partialSnap, machine: 'FULL', range: { days: 'all', from: null, to: '2026-12-19' } }
  check('isFullRangeSnapshot：days=7 false、days=all true、无 range true', mergeLib.isFullRangeSnapshot(partialSnap) === false && mergeLib.isFullRangeSnapshot(fullSnap) === true && mergeLib.isFullRangeSnapshot({ totals: {} }) === true)
  const ignored = mergeLib.applySnapshots(base, [partialSnap])
  check('applySnapshots 忽略带 days=7 的局部快照：totals/daily/models 保持本机', ignored.totals.calls === 1 && ignored.totals.totalTokens === 100 && ignored.daily.length === 1 && ignored.models[0].calls === 1 && !ignored.merged, JSON.stringify(ignored))
  const merged = mergeLib.applySnapshots(base, [fullSnap])
  check('applySnapshots 接受全历史快照并相加', merged.totals.calls === 6 && merged.totals.totalTokens === 600 && merged.merged && merged.merged.count === 1, JSON.stringify(merged))
}

{
  /* 路由级：旧会话落在 7 天外，其快照日不能补进 days=7 的 daily */
  const tOld = Date.parse('2026-12-02T12:00:00+08:00')
  sessions = [mkSession('sOld', tOld, { input: 5000, output: 1000 }), mkSession('s8', t19, { input: 100000, output: 10000 })]
  const u30 = await getJson('/dsh-aliyun-credit/usage.json?days=30&cloud=aliyun&refresh=1')
  check('前置：days=30 时 12-02 与 12-19 都在 daily 并写入快照', u30.ok === true && u30.daily.some((d) => d.date === '2026-12-02') && u30.daily.some((d) => d.date === '2026-12-19'), JSON.stringify(u30.daily.map((d) => d.date)))

  sessions = [mkSession('s8', t19, { input: 100000, output: 10000 })]
  const u7 = await getJson('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun&refresh=1')
  check('days=7：daily 不含 7 天外的快照日 12-02，只剩 12-19', u7.ok === true && !u7.daily.some((d) => d.date === '2026-12-02') && u7.daily.length === 1 && u7.daily[0].date === '2026-12-19', JSON.stringify(u7.daily.map((d) => d.date)))
  check('days=7：totals 只含本机 12-19 的 110,000 tokens，与 daily 合计一致', u7.totals.totalTokens === 110000 && u7.daily.reduce((n, d) => n + d.totalTokens, 0) === u7.totals.totalTokens, JSON.stringify({ totals: u7.totals.totalTokens, daily: u7.daily.reduce((n, d) => n + d.totalTokens, 0) }))

  /* 删掉本机会话后：范围内 12-19 仍由快照兜底，且分项自洽 */
  sessions = []
  const uGone = await getJson('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun&refresh=1')
  const g19 = uGone.daily.find((d) => d.date === '2026-12-19')
  const gsum = g19 ? g19.inputTokens + g19.cacheReadTokens + g19.cacheWriteTokens + g19.outputTokens + g19.reasoningTokens : -1
  check('会话被删后 days=7：12-19 仍由快照保留 110,000 tokens 且标 fromSnapshot', uGone.ok === true && g19 && g19.fromSnapshot === true && g19.totalTokens === 110000 && g19.calls === 1, JSON.stringify(g19))
  check('被快照覆盖的 12-19：旧分项不再残留（合计 0 且 breakdownUnavailable）', g19 && gsum === 0 && g19.breakdownUnavailable === true && g19.inputTokens === 0 && g19.outputTokens === 0, JSON.stringify(g19))
  check('会话被删后 days=7：仍不含 7 天外的 12-02', !uGone.daily.some((d) => d.date === '2026-12-02'), JSON.stringify(uGone.daily.map((d) => d.date)))

  sessions = [mkSession('s8', t19, { input: 100000, output: 10000 })]
  const snapOut = await getJson('/dsh-aliyun-credit/usage.json?snapshot=1&days=7&cloud=aliyun&refresh=1')
  check('snapshot=1 导出固定为全历史 + 全部云口径（忽略请求里的 days=7&cloud=aliyun）', snapOut.ok === true && snapOut.snapshot && snapOut.snapshot.range && snapOut.snapshot.range.days === 'all' && snapOut.snapshot.totals.calls === 1 && snapOut.snapshot.totals.totalTokens === 110000, JSON.stringify(snapOut.snapshot && { range: snapOut.snapshot.range, totals: snapOut.snapshot.totals }))
  check('导出的快照是可用于合并的全历史快照', mergeLib.isFullRangeSnapshot(snapOut.snapshot) === true)
}

/* ====================================================================== */
console.log('[6] 插件路由入口：同源 / Content-Type 防护（GET 也拦跨站）')
{
  const beforeRaw = readFileSync(ACCOUNTS_FILE, 'utf8')
  const crossPost = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { host: '127.0.0.1:56688', origin: 'https://evil.example', 'content-type': 'application/json' },
  })
  const crossBody = JSON.parse(crossPost.body)
  check('跨站 Origin POST：403 且 ok=false', crossPost.status === 403 && crossBody.ok === false && String(crossBody.error).includes('origin'), crossPost.status + ' ' + crossPost.body.slice(0, 120))
  check('跨站 Origin POST 被拒且不产生副作用（账户文件未变、layout 未写入）', readFileSync(ACCOUNTS_FILE, 'utf8') === beforeRaw && readAccountsFile().prefs.layout !== 'compact', JSON.stringify(readAccountsFile().prefs.layout))

  const crossRef = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { host: '127.0.0.1:56688', referer: 'https://evil.example/page', 'content-type': 'application/json' },
  })
  check('跨站 Referer POST：403 且不产生副作用', crossRef.status === 403 && JSON.parse(crossRef.body).ok === false && readFileSync(ACCOUNTS_FILE, 'utf8') === beforeRaw, crossRef.status + ' ' + crossRef.body.slice(0, 120))

  const plain = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'content-type': 'text/plain' },
  })
  check('同源 text/plain POST：415 且不产生副作用', plain.status === 415 && JSON.parse(plain.body).ok === false && readFileSync(ACCOUNTS_FILE, 'utf8') === beforeRaw, plain.status + ' ' + plain.body.slice(0, 120))

  const form = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'content-type': 'application/x-www-form-urlencoded' },
  })
  check('同源表单 POST：同样 415', form.status === 415 && readFileSync(ACCOUNTS_FILE, 'utf8') === beforeRaw, form.status)

  const same = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'content-type': 'application/json; charset=utf-8' },
  })
  const sameBody = JSON.parse(same.body)
  check('同源 application/json; charset=utf-8 POST：放行并写入', same.status === 200 && sameBody.ok === true && sameBody.settings.prefs.layout === 'compact' && readAccountsFile().prefs.layout === 'compact', same.status + ' ' + same.body.slice(0, 160))

  const plainJson = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'standard' },
    headers: { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'content-type': 'application/json' },
  })
  check('同源 application/json POST：放行并恢复 layout=standard', plainJson.status === 200 && JSON.parse(plainJson.body).ok === true && readAccountsFile().prefs.layout === 'standard', plainJson.status + ' ' + plainJson.body.slice(0, 160))

  const crossGet = await call('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun', {
    headers: { host: '127.0.0.1:56688', 'sec-fetch-site': 'cross-site' },
  })
  check('GET usage.json 带 Sec-Fetch-Site: cross-site：403', crossGet.status === 403 && JSON.parse(crossGet.body).ok === false && String(JSON.parse(crossGet.body).error).includes('cross-site'), crossGet.status + ' ' + crossGet.body.slice(0, 120))

  const crossGetOrigin = await call('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun', {
    headers: { host: '127.0.0.1:56688', origin: 'https://evil.example' },
  })
  check('GET usage.json 带跨站 Origin：403', crossGetOrigin.status === 403 && JSON.parse(crossGetOrigin.body).ok === false, crossGetOrigin.status + ' ' + crossGetOrigin.body.slice(0, 120))

  const sameSiteGet = await call('/dsh-aliyun-credit/settings.json', {
    headers: { host: '127.0.0.1:56688', origin: 'http://127.0.0.1:56688', 'sec-fetch-site': 'same-origin' },
  })
  check('GET settings.json 带同源 Origin + same-origin：放行', sameSiteGet.status === 200 && JSON.parse(sameSiteGet.body).ok === true, sameSiteGet.status)

  const noHeadGet = await call('/dsh-aliyun-credit/settings.json', { headers: {} })
  check('无 Origin/Referer/Sec-Fetch-Site 的 GET（脚本）：放行', noHeadGet.status === 200 && JSON.parse(noHeadGet.body).ok === true, noHeadGet.status)

  const noHeadPost = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'compact' },
    headers: { 'content-type': 'application/json' },
  })
  check('无 Origin/Referer/Sec-Fetch-Site 的 application/json POST（脚本）：放行', noHeadPost.status === 200 && JSON.parse(noHeadPost.body).ok === true && readAccountsFile().prefs.layout === 'compact', noHeadPost.status + ' ' + noHeadPost.body.slice(0, 140))
  const noHeadPlain = await call('/dsh-aliyun-credit/settings.json', {
    method: 'POST',
    body: { action: 'prefs', layout: 'standard' },
    headers: { 'content-type': 'text/plain' },
  })
  check('无 Origin 头的 text/plain POST 仍按写方法规则拒绝 415', noHeadPlain.status === 415 && readAccountsFile().prefs.layout === 'compact', noHeadPlain.status)
  /* 收尾恢复 layout */
  await call('/dsh-aliyun-credit/settings.json', { method: 'POST', body: { action: 'prefs', layout: 'standard' } })
}

/* ====================================================================== */
console.log('[7] 旧版本已落盘的非法 usageStart：读取时回退自动起点，不抛 RangeError')
{
  cleanup()
  writeAccounts({ usageStart: '2026-02-31' })
  const routes2 = new Map()
  const ctx2 = makeCtx(routes2)
  const mod2 = await import('../index.js?corrupt-usage-start=1')
  const cleanup2 = mod2.apply({ inject: (names, fn) => { fn(ctx2); return { dispose() {} } }, get: ctx2.get }, {})
  const client2 = makeClient(routes2)
  const res = await client2.call('/dsh-aliyun-credit/usage.json?days=7&cloud=aliyun&refresh=1')
  const u = JSON.parse(res.body)
  check('落盘 usageStart=2026-02-31 时 /usage 仍 ok=true（不进入永久 UsageError）', res.status === 200 && u.ok === true && !u.code, res.status + ' ' + res.body.slice(0, 200))
  check('落盘非法值被忽略：回退自动起点且 usageStartAt 有限可序列化', u.usageStartAuto === true && u.usageStart !== '2026-02-31' && typeof u.usageStartAt === 'string' && !Number.isNaN(Date.parse(u.usageStartAt)) && u.usageStartAt === new Date(installedAt).toISOString(), JSON.stringify({ auto: u.usageStartAuto, start: u.usageStart, at: u.usageStartAt }))
  cleanup2()
}

const failed = results.filter((r) => !r.ok).length
console.log('\n' + (results.length - failed) + '/' + results.length + ' 通过')
if (failed) process.exitCode = 1

/**
 * 多账号元数据存储（不含密钥）。
 *
 * 密钥本身仍然交给 DSH 凭据服务保存（每个账号一对 ref 名），这里只记录：
 *   id / 显示名 / akRef / skRef / 打码后的 AK / 创建时间 / 最近一次校验结果。
 *
 * 文件：$DSH_HOME/.dsh-aliyun-credit-accounts.json（Windows 默认 ~/.dsh/…），权限 0600。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const LEGACY_AK_REF = 'ALIYUN_BILLING_AK'
export const LEGACY_SK_REF = 'ALIYUN_BILLING_SK'
export const LEGACY_ACCOUNT_ID = 'default'
export const MAX_ACCOUNTS = 12
/**
 * 统计口径偏好：
 * - couponExclude = 不计入“可用合计”的券类别（默认排除满减券，需满额才可用）
 * - budget = 预算告警阈值（元）；day/month 为 0 表示关闭
 * - schedule = 闲忙时规则的本地补充：extraHolidays 为额外按“全天闲时”处理的日期（YYYY-MM-DD）。
 *   忙时窗口与法定节假日内置在 lib/schedule.js，由阿里云百炼对 DeepSeek 的官方口径确定。
 * - providerMap = 用户手动把某个模型 provider 归为阿里云（DSH 的 provider 由用户自填，
 *   内置别名认不出的写法可在这里指定），形如 { "myproxy": "aliyun" }。
 * - excludeProviders = 用户手动排除的来源关键字（不区分大小写、按子串匹配），
 *   只影响用量页统计；是否属于其它云由用户自行填写，后端不内置任何其它云厂商归属。
 */
export const DEFAULT_PREFS = { couponExclude: ['fulldiscount'], budget: { day: 0, month: 0 }, layout: 'standard', schedule: { extraHolidays: [] }, providerMap: {}, usageStart: '', excludeProviders: ['workbuddy'], usageCloudDefault: true, usageMerge: true }

/** 要从用量统计里排除的来源关键字（provider 名，大小写不敏感、按子串匹配，如 workbuddy 覆盖 workbuddy-global）。 */
export function normExcludeProviders(raw) {
  const list = []
  for (const v of Array.isArray(raw) ? raw : []) {
    const s = String(v == null ? '' : v).trim().toLowerCase()
    if (!s || s.length > 80 || list.includes(s)) continue
    list.push(s)
    if (list.length >= 20) break
  }
  return list
}

/** 校验 'YYYY-MM-DD' 是真实存在的日历日期（UTC 回读年月日一致），避免 2026-02-31 之类被 Date 滚动。 */
export function isValidDateKey(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(0)
  dt.setUTCHours(0, 0, 0, 0)
  dt.setUTCFullYear(y, m - 1, d)
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** 用量统计起点：'YYYY-MM-DD'（必须是真实日历日期）或 ''（空 = 自动，插件首次运行起）。非法值归 ''。 */
export function normUsageStart(raw) {
  const s = String(raw == null ? '' : raw).trim()
  return isValidDateKey(s) ? s : ''
}

/** 侧栏显示档位：standard=图标+「可用」+金额；compact=图标+简称+紧凑金额；icon=只有图标。 */
export const LAYOUTS = ['standard', 'compact', 'icon']

/** 预算阈值只接受 >=0 的有限数字，其它一律归 0（关闭）。 */
export function normBudget(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const one = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0
  }
  return { day: one(src.day), month: one(src.month) }
}

/** 闲忙时规则的本地补充项；日期非法则丢弃，最多保留 60 条。 */
export function normSchedule(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const list = []
  for (const v of Array.isArray(src.extraHolidays) ? src.extraHolidays : []) {
    const s = String(v || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || list.includes(s)) continue
    list.push(s)
    if (list.length >= 60) break
  }
  return { extraHolidays: list.sort() }
}

/** provider → 云 的手动归档；只接受 aliyun，最多 200 条（旧的其它云映射在归一化时丢弃）。 */
export const CLOUD_IDS = ['aliyun']

export function normProviderMap(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  let n = 0
  for (const [key, cloud] of Object.entries(src)) {
    const k = String(key || '').trim()
    if (!k || k.length > 80) continue
    if (!CLOUD_IDS.includes(cloud)) continue
    out[k] = cloud
    n += 1
    if (n >= 200) break
  }
  return out
}

const emptyPrefs = () => ({
  couponExclude: [...DEFAULT_PREFS.couponExclude],
  budget: { ...DEFAULT_PREFS.budget },
  layout: DEFAULT_PREFS.layout,
  schedule: { extraHolidays: [] },
  providerMap: {},
  usageStart: '',
  excludeProviders: [...DEFAULT_PREFS.excludeProviders],
  usageCloudDefault: DEFAULT_PREFS.usageCloudDefault,
  usageMerge: DEFAULT_PREFS.usageMerge,
})

export function accountsPath() {
  const base = process.env.DSH_HOME ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(base, '.dsh-aliyun-credit-accounts.json')
}

function normalize(raw) {
  const doc = raw && typeof raw === 'object' ? raw : {}
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  const clean = []
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue
    const id = typeof a.id === 'string' ? a.id.trim() : ''
    const akRef = typeof a.akRef === 'string' ? a.akRef.trim() : ''
    const skRef = typeof a.skRef === 'string' ? a.skRef.trim() : ''
    if (!id || !akRef || !skRef) continue
    const rawLabel = typeof a.label === 'string' ? a.label.trim() : ''
    /* 旧数据里的「默认账号」「账号 123…」都是自动生成的，应当允许被 RAM 用户名覆盖。 */
    const autoLabel = a.autoLabel === true || !rawLabel || rawLabel === '默认账号' || /^账号 \d+$/.test(rawLabel)
    clean.push({
      id,
      label: rawLabel,
      akRef,
      skRef,
      akMasked: typeof a.akMasked === 'string' && a.akMasked ? a.akMasked : null,
      accountId: typeof a.accountId === 'string' && a.accountId ? a.accountId : '',
      alias: typeof a.alias === 'string' ? a.alias : '',
      aliasAt: typeof a.aliasAt === 'string' ? a.aliasAt : null,
      autoLabel,
      labelAt: typeof a.labelAt === 'string' ? a.labelAt : null,
      createdAt: typeof a.createdAt === 'string' ? a.createdAt : null,
      lastTestAt: typeof a.lastTestAt === 'string' ? a.lastTestAt : null,
      lastTestOk: typeof a.lastTestOk === 'boolean' ? a.lastTestOk : null,
      legacy: a.legacy === true,
    })
  }
  let activeId = typeof doc.activeId === 'string' ? doc.activeId : null
  if (!clean.some((a) => a.id === activeId)) activeId = clean.length ? clean[0].id : null
  const prefsIn = doc.prefs && typeof doc.prefs === 'object' ? doc.prefs : {}
  const couponExclude = Array.isArray(prefsIn.couponExclude)
    ? prefsIn.couponExclude.filter((k) => typeof k === 'string' && k)
    : [...DEFAULT_PREFS.couponExclude]
  const layout = LAYOUTS.includes(prefsIn.layout) ? prefsIn.layout : DEFAULT_PREFS.layout
  return {
    version: 1,
    activeId,
    accounts: clean,
    prefs: {
      couponExclude,
      budget: normBudget(prefsIn.budget),
      layout,
      schedule: normSchedule(prefsIn.schedule),
      providerMap: normProviderMap(prefsIn.providerMap),
      usageStart: normUsageStart(prefsIn.usageStart),
      excludeProviders: prefsIn.excludeProviders === undefined ? [...DEFAULT_PREFS.excludeProviders] : normExcludeProviders(prefsIn.excludeProviders),
      usageCloudDefault: prefsIn.usageCloudDefault === undefined ? DEFAULT_PREFS.usageCloudDefault : prefsIn.usageCloudDefault !== false,
      usageMerge: prefsIn.usageMerge === undefined ? DEFAULT_PREFS.usageMerge : prefsIn.usageMerge !== false,
    },
    installedAt: Number.isFinite(Number(doc.installedAt)) && Number(doc.installedAt) > 0 ? Number(doc.installedAt) : null,
  }
}

export function loadAccounts() {
  const file = accountsPath()
  if (!existsSync(file)) return { version: 1, activeId: null, accounts: [], prefs: emptyPrefs() }
  try {
    return normalize(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { version: 1, activeId: null, accounts: [], prefs: emptyPrefs() }
  }
}

export function saveAccounts(state) {
  const file = accountsPath()
  /* 只落这些字段：不存 AK 打码、更不存明文。 */
  const accounts = (state.accounts || []).map((a) => ({
    id: a.id,
    label: a.label || '',
    akRef: a.akRef,
    skRef: a.skRef,
    accountId: a.accountId || '',
    alias: a.alias || '',
    aliasAt: a.aliasAt || null,
    autoLabel: a.autoLabel === true,
    labelAt: a.labelAt || null,
    createdAt: a.createdAt || null,
    lastTestAt: a.lastTestAt || null,
    lastTestOk: a.lastTestOk === undefined ? null : a.lastTestOk,
    legacy: a.legacy === true,
  }))
  const prefs = state.prefs && typeof state.prefs === 'object' ? state.prefs : {}
  const doc = {
    version: 1,
    activeId: state.activeId || null,
    accounts,
    prefs: {
      couponExclude: Array.isArray(prefs.couponExclude) ? prefs.couponExclude.filter((k) => typeof k === 'string' && k) : [],
      budget: normBudget(prefs.budget),
      layout: LAYOUTS.includes(prefs.layout) ? prefs.layout : DEFAULT_PREFS.layout,
      schedule: normSchedule(prefs.schedule),
      providerMap: normProviderMap(prefs.providerMap),
      usageStart: normUsageStart(prefs.usageStart),
      excludeProviders: prefs.excludeProviders === undefined ? [...DEFAULT_PREFS.excludeProviders] : normExcludeProviders(prefs.excludeProviders),
      usageCloudDefault: prefs.usageCloudDefault === undefined ? DEFAULT_PREFS.usageCloudDefault : prefs.usageCloudDefault !== false,
      usageMerge: prefs.usageMerge === undefined ? DEFAULT_PREFS.usageMerge : prefs.usageMerge !== false,
    },
    installedAt: Number.isFinite(Number(state.installedAt)) && Number(state.installedAt) > 0 ? Number(state.installedAt) : null,
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return file
}

export function findAccount(state, id) {
  if (!state || !Array.isArray(state.accounts)) return null
  if (!id) return null
  return state.accounts.find((a) => a.id === id) || null
}

/** 当前生效账号：activeId 命中就用它，否则第一个。 */
export function activeAccount(state) {
  if (!state || !Array.isArray(state.accounts) || state.accounts.length === 0) return null
  return findAccount(state, state.activeId) || state.accounts[0]
}

/**
 * 旧版单账号迁移：只有一对 ALIYUN_BILLING_AK/SK 且账号表为空时，
 * 直接把它登记成 id=default 的账号（复用原 ref，不复制密钥）。
 */
export function ensureLegacy(state, legacyAvailable) {
  if (!state || !Array.isArray(state.accounts)) return false
  if (state.accounts.length > 0) return false
  if (!legacyAvailable) return false
  state.accounts.push({
    id: LEGACY_ACCOUNT_ID,
    label: '',
    akRef: LEGACY_AK_REF,
    skRef: LEGACY_SK_REF,
    akMasked: null,
    accountId: '',
    autoLabel: true,
    createdAt: new Date().toISOString(),
    lastTestAt: null,
    lastTestOk: null,
    legacy: true,
  })
  state.activeId = LEGACY_ACCOUNT_ID
  return true
}

export function newAccountId(state) {
  for (let i = 0; i < 20; i += 1) {
    const id = 'acc_' + randomBytes(4).toString('hex')
    if (!findAccount(state, id)) return id
  }
  return 'acc_' + Date.now().toString(36)
}

export function refsFor(id) {
  const tag = String(id).replace(/[^0-9A-Za-z]/g, '_').toUpperCase()
  return { akRef: 'ALIYUN_BILLING_AK_' + tag, skRef: 'ALIYUN_BILLING_SK_' + tag }
}

export function addAccount(state, { id, label, akMasked, akRef, skRef }) {
  if (state.accounts.length >= MAX_ACCOUNTS) throw new Error(`最多只能保存 ${MAX_ACCOUNTS} 个账号`)
  if (findAccount(state, id)) throw new Error('账号 id 重复：' + id)
  const given = label && String(label).trim() ? String(label).trim() : ''
  const rec = {
    id,
    label: given,
    akRef,
    skRef,
    akMasked: akMasked || null,
    accountId: '',
    autoLabel: !given,
    createdAt: new Date().toISOString(),
    lastTestAt: new Date().toISOString(),
    lastTestOk: true,
    legacy: false,
  }
  state.accounts.push(rec)
  if (!state.activeId) state.activeId = id
  return rec
}

export function updateAccount(state, id, patch) {
  const acc = findAccount(state, id)
  if (!acc) throw new Error('账号不存在：' + id)
  if (patch.label !== undefined) {
    const next = patch.label && String(patch.label).trim() ? String(patch.label).trim() : ''
    if (next) {
      acc.label = next
      acc.autoLabel = false
    }
  }
  if (patch.akMasked !== undefined && patch.akMasked) acc.akMasked = patch.akMasked
  if (patch.accountId !== undefined) acc.accountId = String(patch.accountId || '')
  if (patch.autoLabel !== undefined) acc.autoLabel = patch.autoLabel === true
  if (patch.lastTestOk !== undefined) acc.lastTestOk = patch.lastTestOk
  if (patch.lastTestAt !== undefined) acc.lastTestAt = patch.lastTestAt
  return acc
}

export function removeAccount(state, id) {
  const idx = state.accounts.findIndex((a) => a.id === id)
  if (idx < 0) throw new Error('账号不存在：' + id)
  const [gone] = state.accounts.splice(idx, 1)
  if (state.activeId === id) state.activeId = state.accounts.length ? state.accounts[0].id : null
  return gone
}

export function setActive(state, id) {
  const acc = findAccount(state, id)
  if (!acc) throw new Error('账号不存在：' + id)
  state.activeId = id
  return acc
}

/** 返回给前端的账号清单（不含 ref 细节，只给打码 AK 与状态）。 */
export function publicAccounts(state) {
  return (state.accounts || []).map((a) => ({
    id: a.id,
    label: a.label || '',
    accountId: a.accountId || '',
    autoLabel: a.autoLabel === true,
    active: a.id === state.activeId,
    lastTestOk: a.lastTestOk,
    lastTestAt: a.lastTestAt,
    legacy: a.legacy === true,
  }))
}

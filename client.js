/**
 * Client 半边：侧栏一行（图标 + 「第三方余额」 + 行尾金额）与主栏整页（明细 / 流水 / 用量 / 设置）。
 * 自带数据层，不依赖任何其它插件包；数据经 host 路由 /dsh-aliyun-credit/*.json 取得。
 */
window.__ModuleLoader__.load({
  id: 'dsh-aliyun-credit',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'aliyun-credit'
    const OVERVIEW_URL = '/dsh-aliyun-credit/overview.json'
    const SETTINGS_URL = '/dsh-aliyun-credit/settings.json'
    const FLOWS_URL = '/dsh-aliyun-credit/flows.json'
    const USAGE_URL = '/dsh-aliyun-credit/usage.json'
    const PRICING_URL = '/dsh-aliyun-credit/pricing.json'
    const MODELS_DEV_URL = '/dsh-aliyun-credit/models-dev.json'
    const POLL_MS = 60000

    /* ---------------------------------------------------------------- store */

    const store = { payload: null, loading: true, error: null, listeners: new Set(), timer: null, inflight: null }

/* 当前查看的 RAM 用户（null = 用后端的 active）；accountFilter 是上层的阿里云账号过滤。 */
const ui = { accountId: null, accountFilter: 'all', exportFmt: 'xlsx' }
const accStore = { list: [], activeId: null, maxAccounts: 12, loaded: false, inflight: null, holidays: null, schedule: null }
/** 券类型中英文对照（与阿里云费用中心「卡券」页的券类型一致）。 */
const CATEGORY_LABELS = { voucher: '代金券', fulldiscount: '满减券', discount: '折扣券' }

/** 按阿里云账号分组：一个阿里云账号下可以有多个 RAM 用户（每个 RAM 用户一条凭据）。 */
function groupByAccount(list) {
  const map = new Map()
  for (const a of list || []) {
    const key = a.accountId || 'unknown'
    if (!map.has(key)) map.set(key, { key, accountId: a.accountId || '', alias: a.alias || '', items: [] })
    const g = map.get(key)
    if (!g.alias && a.alias) g.alias = a.alias
    g.items.push(a)
  }
  return Array.from(map.values())
}

const accountTitle = (g) => (g.alias ? g.alias + ' · ' + (g.accountId || '未识别') : (g.accountId ? '账号 ' + g.accountId : '未识别阿里云账号'))

/** 两级选择：先按阿里云账号过滤，再选该账号下的 RAM 用户。 */
function AccountPickers({ accs }) {
  const groups = groupByAccount(accs.list)
  const filter = ui.accountFilter || 'all'
  const items = filter === 'all' ? accs.list : (((groups.find((g) => g.key === filter) || {}).items) || [])
  const acctOptions = [['all', '全部账号（' + groups.length + '）']].concat(groups.map((g) => [g.key, accountTitle(g)]))
  const ramOptions = items.length ? items.map((a) => [a.id, a.label || '未命名 RAM 用户']) : [['', '没有 RAM 用户']]
  const pickAccount = (v) => {
    ui.accountFilter = v
    const next = v === 'all' ? accs.list : (((groups.find((g) => g.key === v) || {}).items) || [])
    if (next.length && !next.some((a) => a.id === ui.accountId)) setAccount(next[0].id)
    else emit()
  }
  return [
    h('div', { className: 'dac-fld', key: 'acct' },
      h('span', { className: 'dac-fldlab' }, '阿里云账号'),
      h(Select, { value: filter, options: acctOptions, onChange: pickAccount, title: '按阿里云账号筛选 RAM 用户' })),
    h('div', { className: 'dac-fld', key: 'ram' },
      h('span', { className: 'dac-fldlab' }, 'RAM 用户'),
      h(Select, { value: ui.accountId || (accs.activeId || ''), options: ramOptions, onChange: setAccount, title: '选择要查看的 RAM 用户' })),
  ]
}

    function loadAccounts(force) {
      if (accStore.inflight) return accStore.inflight
      accStore.inflight = fetch(SETTINGS_URL, { cache: 'no-store' })
        .then((r) => r.json())
        .then((out) => {
          if (out && out.ok) {
            accStore.list = out.accounts || []
            accStore.activeId = out.activeId || null
            accStore.maxAccounts = out.maxAccounts || 12
            accStore.prefs = out.prefs || { couponExclude: [], budget: { day: 0, month: 0 }, layout: 'standard' }
            accStore.couponCategories = out.couponCategories || []
            /* 设置接口在 accounts 之外还下发节假日年度表与当前忙/闲时；不回写的话导入成功后界面永远读不到。 */
            accStore.holidays = out.holidays || null
            accStore.schedule = out.schedule || null
            accStore.loaded = true
            /* 选中的 RAM 用户被删掉时回落到当前生效账号，避免请求继续带旧 id。 */
            if (!ui.accountId || !accStore.list.some((a) => a.id === ui.accountId)) ui.accountId = accStore.activeId
          }
        })
        .catch(() => {})
        .then(() => { accStore.inflight = null; emit() })
      return accStore.inflight
    }

    function useAccounts() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        const fn = () => setTick((t) => t + 1)
        store.listeners.add(fn)
        if (!accStore.loaded) loadAccounts(false)
        return () => { store.listeners.delete(fn) }
      }, [])
      return accStore
    }

    /** 切换查看的账号：先写后端 active，再按新账号重新拉一次余额。 */
    function setAccount(id) {
      const changed = ui.accountId !== id
      ui.accountId = id
      /* 换了 RAM 用户就先把旧账号的载荷清掉，避免新账号名称下短暂显示旧账号余额。 */
      if (changed) { store.payload = null; store.loading = true; store.error = null }
      fetch(SETTINGS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ action: 'activate', id }),
      }).catch(() => {})
      emit()
      load(true)
    }

    function emit() {
      for (const fn of Array.from(store.listeners)) {
        try { fn() } catch { /* 单个订阅者异常不影响其它 */ }
      }
    }

    function load(force) {
      const acct = ui.accountId || ''
      const existing = store.inflight
      /* 同一账号的普通轮询可以搭在途请求的便车；强制刷新必须重新发，旧请求的响应作废。 */
      if (existing && existing.accountId === acct && (existing.force || !force)) return existing.promise
      const qs = []
      if (force) qs.push('refresh=1')
      if (acct) qs.push('account=' + encodeURIComponent(acct))
      const record = { accountId: acct, force: !!force, promise: null }
      record.promise = fetch(OVERVIEW_URL + (qs.length ? '?' + qs.join('&') : ''), { cache: 'no-store' })
        .then((res) => res.json())
        .then((payload) => {
          if (store.inflight !== record) return
          store.payload = payload
          store.error = null
          if (!ui.accountId && payload && payload.account && payload.account.id) ui.accountId = payload.account.id
        })
        .catch((err) => { if (store.inflight === record) store.error = String((err && err.message) || err) })
        .then(() => {
          if (store.inflight !== record) return
          store.loading = false
          store.inflight = null
          emit()
        })
      store.inflight = record
      return record.promise
    }

    function startPolling() {
      if (store.timer) return
      load(false)
      store.timer = setInterval(() => {
        if (store.listeners.size === 0) { clearInterval(store.timer); store.timer = null; return }
        load(false)
      }, POLL_MS)
    }

    function useStore() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        const fn = () => setTick((t) => t + 1)
        store.listeners.add(fn)
        startPolling()
        return () => { store.listeners.delete(fn) }
      }, [])
      return store
    }

    /* ---------------------------------------------------------------- utils */

    const fmt = (n) => '¥' + (Number.isFinite(n) ? n : 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    /** 紧凑金额：>=1000 取整、否则一位小数（侧栏 narrow 用）。 */
    const fmtShort = (n) => {
      const v = Number.isFinite(n) ? n : 0
      const body = Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : String(Math.round(v * 10) / 10)
      return '¥' + body
    }
    /** 整数千分位（tokens、调用次数）。 */
    const fmtInt = (n) => Math.round(num(n)).toLocaleString('zh-CN')
    /** 紧凑 tokens：大数用「万 / 亿」，精确值放在明细表里。 */
    const fmtTokens = (n) => {
      const v = num(n)
      if (v >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿'
      if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万'
      return fmtInt(v)
    }
    /** 估算金额：很小时保留 4 位，避免一次调用被显示成 ¥0.00。 */
    const fmtCost = (n) => {
      const v = num(n)
      return v > 0 && v < 0.01 ? '¥' + v.toFixed(4) : fmt(v)
    }
    const fmtPct = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : String(Math.round(Number(v) * 100) / 100) + '%')
    const fmtPrice = (v) => { const n = Number(v); return Number.isFinite(n) ? String(n) : '—' }
    const discountLabel = (v) => { const d = Number(v) * 10; return Number.isFinite(d) ? String(Math.round(d * 100) / 100) + ' 折' : '—' }

    /* ==== XLSX-BEGIN 最小 xlsx 写出器（不压缩 ZIP + inlineStr，免依赖） ==== */
    const CRC_TABLE = (() => {
      const t = new Uint32Array(256)
      for (let i = 0; i < 256; i += 1) {
        let c = i
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        t[i] = c >>> 0
      }
      return t
    })()
    function crc32(bytes) {
      let c = 0xffffffff
      for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8)
      return (c ^ 0xffffffff) >>> 0
    }
    /** 只做 store（method=0）的 ZIP，够 Excel 用，省掉压缩实现。 */
    function zipStore(entries) {
      const enc = new TextEncoder()
      const u16 = (n) => [n & 255, (n >>> 8) & 255]
      const u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]
      const DOS_TIME = 0
      const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 20
      const parts = []
      const cd = []
      let offset = 0
      for (const e of entries) {
        const nameBytes = enc.encode(e.name)
        const data = e.data
        const crc = crc32(data)
        const local = new Uint8Array([].concat(
          u32(0x04034b50), u16(20), u16(0), u16(0), u16(DOS_TIME), u16(DOS_DATE),
          u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
        ))
        parts.push(local, nameBytes, data)
        cd.push(new Uint8Array([].concat(
          u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(DOS_TIME), u16(DOS_DATE),
          u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset),
        )), nameBytes)
        offset += local.length + nameBytes.length + data.length
      }
      let cdSize = 0
      for (const b of cd) cdSize += b.length
      const eocd = new Uint8Array([].concat(
        u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(cdSize), u32(offset), u16(0),
      ))
      const out = new Uint8Array(offset + cdSize + eocd.length)
      let p = 0
      for (const b of parts) { out.set(b, p); p += b.length }
      for (const b of cd) { out.set(b, p); p += b.length }
      out.set(eocd, p)
      return out
    }
    const xmlEsc = (s) => String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    function colName(i) {
      let n = i
      let s = ''
      do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1 } while (n >= 0)
      return s
    }
    /** 单表 XML：表头加粗、首行冻结、金额列千分位两位小数。 */
    function sheetXml(sheet) {
      const rows = sheet.rows || []
      const money = new Set((sheet.moneyCols || []).map(Number))
      const cols = (sheet.widths || []).map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('')
      const body = rows.map((row, ri) => {
        const cells = row.map((v, ci) => {
          if (v === null || v === undefined || v === '') return ''
          const ref = colName(ci) + (ri + 1)
          if (typeof v === 'number' && Number.isFinite(v)) {
            const style = ri === 0 ? 1 : (money.has(ci) ? 2 : 0)
            return '<c r="' + ref + '"' + (style ? ' s="' + style + '"' : '') + '><v>' + v + '</v></c>'
          }
          const style = ri === 0 ? 1 : 0
          return '<c r="' + ref + '"' + (style ? ' s="' + style + '"' : '') + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>'
        }).join('')
        return '<row r="' + (ri + 1) + '">' + cells + '</row>'
      }).join('')
      const pane = sheet.freeze === false ? '' : '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<sheetViews><sheetView workbookViewId="0">' + pane + '</sheetView></sheetViews>'
        + (cols ? '<cols>' + cols + '</cols>' : '')
        + '<sheetData>' + body + '</sheetData></worksheet>'
    }
    const XLSX_STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>'
      + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
      + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
      + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
    /** sheets: [{ name, rows, widths?, moneyCols?, freeze? }] -> Uint8Array（xlsx 字节） */
    function buildXlsx(sheets) {
      const enc = new TextEncoder()
      const list = sheets && sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }]
      const names = list.map((s, i) => String(s.name || 'Sheet' + (i + 1)).replace(/[\\/?*[\]:]/g, '_').slice(0, 31))
      const files = []
      const sheetOverrides = names.map((nm, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
      files.push({ name: '[Content_Types].xml', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        + sheetOverrides + '</Types>') })
      files.push({ name: '_rels/.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '</Relationships>') })
      files.push({ name: 'xl/workbook.xml', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<sheets>' + names.map((nm, i) => '<sheet name="' + xmlEsc(nm) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>') })
      files.push({ name: 'xl/_rels/workbook.xml.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + names.map((nm, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('')
        + '<Relationship Id="rId' + (names.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        + '</Relationships>') })
      files.push({ name: 'xl/styles.xml', data: enc.encode(XLSX_STYLES) })
      list.forEach((s, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: enc.encode(sheetXml(s)) }))
      return zipStore(files)
    }
    /* ==== XLSX-END ==== */

    /** 统一下载入口：xlsx 走二进制，其余走文本。 */
    const downloadFile = (fileName, payload, mime) => {
      const blob = new Blob([payload], { type: mime })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = fileName
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(url), 3000)
    }
    /** 券清单表格（流水页「导出券清单」用）：面值-余额 推算已用金额。 */
    function couponSheet(coupons, excludeKeys) {
      const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
      const ex = new Set(excludeKeys || [])
      const rows = [['券号', '券名称', '分类', '面值', '余额', '已用', '状态', '生效时间', '到期时间', '计入可用合计']]
      for (const c of coupons || []) {
        rows.push([
          c.no || c.id || '', c.name || '', CATEGORY_LABELS[c.category] || c.category || '代金券',
          toNum(c.nominal), toNum(c.balance),
          Number(Math.max(0, toNum(c.nominal) - toNum(c.balance)).toFixed(2)),
          c.status || '', c.effective || '', c.expiry || '',
          ex.has(c.category) ? '否' : '是',
        ])
      }
      return { name: '代金券清单', rows, widths: [20, 30, 10, 12, 12, 12, 10, 20, 20, 14], moneyCols: [3, 4, 5] }
    }
    const couponFileName = () => 'aliyun-coupons-' + new Date().toISOString().slice(0, 10) + '.xlsx'
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
    /** 现金列缺失（旧数据/部分账单行为空）时回退到应付金额，汇总卡、明细、导出必须用同一口径。 */
    const cashOf = (it) => num(it && it.cash) || num(it && it.payable)
    const pickData = (payload) => (payload && payload.data) || null

    /* ------------------------------------------------------------ 峰/谷时段 */
    function durText(mins) {
      const m = Math.max(0, Math.round(mins))
      if (m < 60) return m + ' 分'
      const h = Math.floor(m / 60)
      const r = m % 60
      return r ? h + ' 小时 ' + r + ' 分' : h + ' 小时'
    }

    /**
     * 当前时段与倒计时文案。时段由服务端按官方规则算好（lib/schedule.js），
     * 前端只负责展示，避免两端各算一套导致不一致。
     */
    function periodText(info, now) {
      if (!info || !info.period) return ''
      const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
      let left = num(info.remainMin)
      if (info.nextAt) left = Math.max(0, Math.round((Number(info.nextAt) - d.getTime()) / 60000))
      const head = info.period === 'peak'
        ? '当前为忙时（原价），'
        : '当前为闲时（5 折），'
      return head + durText(left) + ' 后转入' + (info.nextToLabel || '')
    }

    /**
     * 峰/谷分段统计：账单行 InstanceID 的 token 类型后缀就是阿里云给的时段标记
     * （input_token_peak / output_token_offpeak / input_token_cache_offpeak …），
     * 所以这里按后缀归组，不需要按本机钟点估算。
     */
    function splitPeriods(payload, accountKey, metric, modelKey) {
      const items = (payload && payload.items) || []
      const acc = ACCOUNTS.find((a) => a.key === accountKey) || ACCOUNTS[0]
      const usageMode = metric === 'usage'
      const pool = []
      for (const it of items) {
        if (modelKey && modelKey !== 'all' && it.model !== modelKey) continue
        const share = acc.pick(it)
        const isFree = !!it.free
        if (usageMode && accountKey !== 'all' && (isFree || !(share > 0))) continue
        pool.push({ it, share })
      }
      /* 用量口径先按筛选后的全部行定主导单位，其它单位整行不计入，避免千tokens与「次」相加。 */
      let mainUnit = ''
      if (usageMode) {
        const totals = new Map()
        for (const { it } of pool) {
          const u = it.usageUnit || '次'
          totals.set(u, (totals.get(u) || 0) + num(it.usage))
        }
        let best = -1
        for (const [u, v] of totals) if (v > best) { best = v; mainUnit = u }
      }
      const bucket = () => ({ value: 0, usage: 0, gross: 0, coupon: 0, cash: 0, prepaid: 0, pkg: 0, rows: 0, units: new Map() })
      const out = { peak: bucket(), offpeak: bucket(), unknown: bucket() }
      for (const { it, share } of pool) {
        const u = it.usageUnit || '次'
        if (usageMode && u !== mainUnit) continue
        const tt = String(it.tokenType || '')
        const key = /offpeak$/i.test(tt) ? 'offpeak' : /peak$/i.test(tt) ? 'peak' : 'unknown'
        const b = out[key]
        b.rows += 1
        b.value += usageMode ? num(it.usage) : share
        b.gross += num(it.gross)
        b.coupon += num(it.coupon)
        b.cash += cashOf(it)
        b.prepaid += num(it.prepaid)
        b.pkg += num(it.pkg)
        b.units.set(u, (b.units.get(u) || 0) + num(it.usage))
      }
      for (const k of Object.keys(out)) {
        let best = -1
        let label = ''
        for (const [u, v] of out[k].units) if (v > best) { best = v; label = u }
        out[k].unitLabel = usageMode ? (mainUnit || '次') : (label || '次')
        /* 只展示主导单位的用量；同一格里的其它单位不混加。 */
        out[k].usage = out[k].units.get(out[k].unitLabel) || 0
      }
      return out
    }

    function stampText(iso) {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    }

    function dayText(iso) {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    }

    /* ---------------------------------------------------------------- 侧栏行 */

    /** 行首图标：¥ 形状（随宿主行字色）。 */
    function RowIcon({ size }) {
      const edge = size || 16
      return h('svg', { width: edge, height: edge, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M2.6 3.4h10.8v9.2H2.6z', stroke: 'currentColor', strokeWidth: 1.35, strokeLinejoin: 'round' }),
        h('path', { d: 'M8 5.4 6.4 8.1h3.2L8 10.7', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /** 行尾金额：跟着数据刷新，不进 label（label 不会随数据重渲染）。 */
    function RowTrailing({ wide }) {
      const st = useStore()
      const accs = useAccounts()
      const data = pickData(st.payload)
      const layout = (accs.prefs && accs.prefs.layout) || 'standard'
      /* 图标档：侧栏只留图标，行尾不显示金额。 */
      if (layout === 'icon') return null
      /* 预算状态：超标红色 + ⚠，用到 80% 起转橙；没设阈值时保持原样。 */
      const bs = (st.payload && st.payload.budgetStatus) || null
      const over = !!(bs && (bs.dayOver || bs.monthOver))
      const near = !!(bs && !over && ((bs.dayPct != null && bs.dayPct >= 80) || (bs.monthPct != null && bs.monthPct >= 80)))
      const base = data ? 'var(--dsw-alias-label-primary, #e8ecf4)' : 'var(--dsw-alias-label-secondary, #9aa4b2)'
      const moneyText = data ? (layout === 'compact' ? fmtShort(data.total) : fmt(data.total)) : (st.loading ? '…' : '—')
      const text = (over ? '⚠ ' : '') + moneyText
      const tip = bs
        ? '今日 ' + fmt(num(st.payload.spend && st.payload.spend.day)) + (st.payload.budget.day > 0 ? ' / ' + fmt(num(st.payload.budget.day)) : '') +
          '，本月 ' + fmt(num(st.payload.spend && st.payload.spend.month)) + (st.payload.budget.month > 0 ? ' / ' + fmt(num(st.payload.budget.month)) : '')
        : undefined
      return h('span', {
        title: tip,
        style: {
          fontSize: wide ? 12 : 11,
          color: over ? '#e5484d' : near ? '#d9822b' : base,
          fontWeight: over ? 600 : 400,
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          marginLeft: 6,
        },
      }, text)
    }

    /* ---------------------------------------------------------------- 样式 */

    const CSS = [
      '.dac-root{height:100%;display:flex;flex-direction:column;min-height:0;background:transparent;color:var(--dsw-alias-label-primary,#e8ecf4);font-size:13px;line-height:1.55}',
      '.dac-head{display:flex;align-items:center;gap:8px;padding:14px 22px 12px}',
      '.dac-title{font-size:15px;font-weight:600;flex:1;letter-spacing:.2px}',
      '.dac-iconbtn{width:28px;height:28px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#9aa4b2);cursor:pointer;font-size:13px;line-height:1;display:inline-flex;align-items:center;justify-content:center;padding:0}',
      '.dac-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,#e8ecf4)}',
      '.dac-tabs{display:flex;gap:2px;padding:0 22px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#9aa4b2);font-size:13px;padding:9px 10px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}',
      '.dac-tab[data-on="1"]{color:var(--dsw-alias-label-primary,#e8ecf4);border-bottom-color:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.dac-body{flex:1;min-height:0;overflow:auto;padding:18px 22px 44px}',
      '.dac-card{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));border-radius:12px;padding:16px 18px;margin-bottom:14px}',
      '.dac-kv{display:flex;justify-content:space-between;gap:16px;padding:5px 0;font-size:12.5px;font-variant-numeric:tabular-nums}',
      '.dac-kv>span:first-child{color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-total{font-size:30px;font-weight:600;letter-spacing:.4px;margin:0 0 4px;font-variant-numeric:tabular-nums}',
      '.dac-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#9aa4b2);font-variant-numeric:tabular-nums}',
      '.dac-h{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#9aa4b2);margin:0 0 10px}',
      '.dac-coupon{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:10px;padding:12px 14px;margin-bottom:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07))}',
      '.dac-coupon:last-child{margin-bottom:0}',
      '.dac-badge{font-size:11px;padding:1px 7px;border-radius:999px;background:rgba(0,190,130,.16);color:#22a06b;margin-left:6px}',
      '.dac-btn{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#e8ecf4);border-radius:8px;padding:6px 13px;font-size:12.5px;cursor:pointer;font-family:inherit}',
      '.dac-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}',
      '.dac-btn[disabled]{opacity:.45;cursor:default}',
      '.dac-input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;border-radius:8px;padding:7px 10px;font-size:12.5px;font-family:inherit}',
      '.dac-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.dac-field{margin-bottom:12px}',
      '.dac-label{display:block;font-size:12px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-bottom:5px}',
      '.dac-note{font-size:12px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-top:6px}',
      '.dac-btnmini{padding:3px 9px;font-size:11.5px;border-radius:6px}',
      '.dac-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;overflowWrap:anywhere}',
      '.dac-ok{color:#22a06b}',
      '.dac-bad{color:#e05561}',
      '.dac-empty{text-align:center;color:var(--dsw-alias-label-secondary,#9aa4b2);padding:40px 10px;font-size:13px}',
      '.dac-row{display:flex;align-items:center;gap:10px}',
      '.dac-spacer{flex:1}',
      '.dac-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}',
      '.dac-chip{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.26));background:transparent;color:var(--dsw-alias-label-secondary,#9aa4b2);border-radius:999px;padding:4px 12px;font-size:12px;cursor:pointer;font-family:inherit}',
      '.dac-chip[data-on="1"]{background:var(--dsw-alias-brand-primary,#4c8dff);border-color:var(--dsw-alias-brand-primary,#4c8dff);color:#fff}',
      '.dac-filters{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));border-radius:12px;padding:12px 16px;margin-bottom:14px}',
      '.dac-fld{display:flex;align-items:center;gap:8px}',
      '.dac-fldlab{font-size:12px;color:var(--dsw-alias-label-secondary,#9aa4b2);white-space:nowrap}',
      '.dac-selwrap{position:relative;min-width:136px;max-width:230px}',
      '.dac-selbtn{width:100%;height:30px;display:flex;align-items:center;gap:6px;padding:0 8px;font-family:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary,#e8ecf4);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.26));border-radius:7px;cursor:pointer;text-align:left}',
      '.dac-selbtn:hover{border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.5))}',
      '.dac-selbtn[data-open="1"]{border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.5))}',
      '.dac-selbtn:focus{outline:none}',
      '.dac-selbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:1px}',
      '.dac-selcur{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dac-selarrow{color:var(--dsw-alias-label-secondary,#9aa4b2);font-size:9px;line-height:1;transition:transform .12s}',
      '.dac-selbtn[data-open="1"] .dac-selarrow{transform:rotate(180deg)}',
      '.dac-selpop{position:absolute;z-index:40;top:calc(100% + 5px);left:0;min-width:100%;max-width:340px;padding:4px;background:var(--dsw-alias-bg-layer-3,#252a31);border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:8px;box-shadow:0 10px 26px rgba(0,0,0,.16);max-height:264px;overflow:auto}',
      '.dac-selopt{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:none;background:transparent;color:var(--dsw-alias-label-primary,#e8ecf4);font-family:inherit;font-size:12.5px;text-align:left;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dac-selopt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.dac-selopt[data-active="1"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.dac-selopt[data-on="1"]{color:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.dac-check{margin-left:auto;padding-left:10px;color:var(--dsw-alias-brand-primary,#4c8dff);font-size:12px}',
      '.dac-chart{position:relative;margin:2px 0 6px}',
      '.dac-tip{position:absolute;transform:translate(-50%,-100%);background:var(--dsw-alias-bg-layer-3,rgba(20,22,26,.96));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));border-radius:8px;padding:6px 9px;font-size:11.5px;line-height:1.5;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums;box-shadow:0 6px 18px rgba(0,0,0,.28);z-index:5}',
      '.dac-tipsep{height:1px;margin:4px 0;background:var(--dsw-alias-separator-primary,rgba(127,127,127,.22))}',
      '.dac-heatwrap{margin:2px 0 4px}',
      '.dac-heatchips{margin-bottom:12px}',
      '.dac-heat{display:flex;gap:6px;align-items:flex-start}',
      '.dac-heatdow{display:grid;grid-template-rows:repeat(7,12px);gap:3px;padding-top:16px;font-size:10px;color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-heatdowcell{height:12px;line-height:12px;text-align:right;width:14px}',
      '.dac-heatmain{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dac-heatmonths{display:grid;gap:3px;font-size:10px;color:var(--dsw-alias-label-secondary,#9aa4b2);height:12px}',
      '.dac-heatmonth{white-space:nowrap;overflow:visible}',
      '.dac-heatgrid{display:grid;grid-auto-flow:column;grid-template-rows:repeat(7,12px);gap:3px}',
      '.dac-heatcell{width:12px;height:12px;border-radius:3px;position:relative;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14))}',
      '.dac-heatcell[data-lv="1"]{background:rgba(76,141,255,.28)}',
      '.dac-heatcell[data-lv="2"]{background:rgba(76,141,255,.48)}',
      '.dac-heatcell[data-lv="3"]{background:rgba(76,141,255,.7)}',
      '.dac-heatcell[data-lv="4"]{background:rgba(76,141,255,.95)}',
      '.dac-heattip{display:none;position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);background:var(--dsw-alias-bg-layer-3,rgba(20,22,26,.96));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));border-radius:8px;padding:6px 9px;font-size:11.5px;line-height:1.5;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums;box-shadow:0 6px 18px rgba(0,0,0,.28);z-index:30}',
      '.dac-heatcell:hover .dac-heattip{display:block}',
      '.dac-heattiphd{font-weight:600;margin-bottom:2px}',
      '.dac-heatlegend{display:flex;align-items:center;gap:4px;margin-top:10px;font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-heatswatch{display:inline-block}',
      '.dac-tbl{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}',
      '.dac-tblwrap{max-height:344px;overflow-y:auto;overflow-x:hidden;border-radius:8px;overscroll-behavior:contain}',
      '.dac-tblwrap thead th{position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-layer-3,#20242b)}',
      '.dac-tbl th{text-align:right;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa4b2);padding:6px 8px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-tbl th:first-child,.dac-tbl td:first-child{text-align:left}',
      '.dac-tbl td{text-align:right;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.1))}',
      '.dac-tbl tr:hover td{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.dac-rank{display:flex;flex-direction:column;gap:7px}',
      '.dac-rankrow{display:grid;grid-template-columns:20px minmax(0,1fr) 110px 92px 46px;align-items:center;gap:10px;font-size:12.5px}',
      '.dac-rankno{text-align:right;color:var(--dsw-alias-label-secondary,#9aa4b2);font-variant-numeric:tabular-nums}',
      '.dac-rankname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dac-rankbar{height:8px;border-radius:4px;background:rgba(127,127,127,.16);overflow:hidden}',
      '.dac-rankbar>i{display:block;height:100%;border-radius:4px;background:rgba(76,141,255,.75)}',
      '.dac-rankval,.dac-rankpct{text-align:right;font-variant-numeric:tabular-nums}',
      '.dac-rankpct{color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-date{background:var(--dsw-alias-bg-layer-3,#20242b);color:inherit;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:7px;padding:4px 7px;font-size:12px;font-family:inherit}',
      '.dac-datesep{color:var(--dsw-alias-label-secondary,#9aa4b2);font-size:12px}',
      '.dac-accbar{display:flex;align-items:center;gap:8px;padding:0 22px 10px}',
      '.dac-acct{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:10px;padding:10px 12px;margin-bottom:10px}',
      '.dac-acct:last-child{margin-bottom:0}',
      '.dac-modal{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.48)}',
      '.dac-dialog{display:flex;flex-direction:column;width:min(680px,100%);max-height:min(82vh,760px);overflow:hidden;border-radius:14px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-3,#20242b);color:var(--dsw-alias-label-primary,#e8ecf4);box-shadow:0 20px 56px rgba(0,0,0,.42)}',
      '.dac-dialog.dac-dialog-sm{width:min(520px,100%)}',
      '.dac-dialog.dac-dialog-wide{width:min(1080px,100%);max-height:min(90vh,920px)}',
      '.dac-dialog-head{display:flex;align-items:center;gap:8px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-dialog-title{font-size:14px;font-weight:600;flex:1}',
      '.dac-dialog-body{padding:16px 18px;overflow:auto;min-height:0}',
      '.dac-dialog-foot{display:flex;align-items:center;gap:8px;padding:12px 18px;border-top:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-acctgroup{margin-bottom:14px}',
      '.dac-acctgroup:last-child{margin-bottom:0}',
      '.dac-acctgrouphead{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;margin:0 0 8px}',
      '.dac-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}',
      '.dac-stat{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:12px;padding:12px 14px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05))}',
      '.dac-statlabel{font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-bottom:4px}',
      '.dac-statval{font-size:21px;font-weight:650;letter-spacing:-.01em;font-variant-numeric:tabular-nums;line-height:1.25}',
      '.dac-statsub{font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-top:4px;line-height:1.5}',
      '.dac-dot{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:7px;vertical-align:1px}',
      '.dac-trend{display:flex;align-items:flex-end;gap:3px;height:158px;padding:6px 2px 0;overflow-x:auto;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-trendcol{flex:1 0 8px;max-width:34px;display:flex;align-items:flex-end;height:100%}',
      '.dac-trendstack{display:flex;flex-direction:column-reverse;width:100%;border-radius:3px 3px 0 0;overflow:hidden;background:rgba(127,127,127,.08);min-height:1px}',
      '.dac-trendstack>i{display:block;width:100%;min-height:1px}',
      '.dac-trendcol:hover .dac-trendstack{filter:brightness(1.15)}',
      '.dac-trendaxis{display:flex;justify-content:space-between;font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-top:4px}',
      '.dac-trendlegend{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dac-tblwrap.dac-tblscroll{overflow-x:auto}',
      '.dac-sesstitle{display:flex;align-items:center;gap:6px;font-weight:550}',
      '.dac-sessmeta{font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b2);margin-top:3px;overflow-wrap:anywhere}',
      '.dac-caret{display:inline-block;width:12px;color:var(--dsw-alias-label-secondary,#9aa4b2);font-size:11px}',
      '.dac-sesstr td{cursor:pointer}',
      '.dac-sesstr:hover td{background:rgba(127,127,127,.06)}',
      '.dac-sesstr.dac-open td{background:rgba(76,141,255,.07)}',
      '.dac-sessdetailrow td{padding:0 10px 12px!important;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-sessdetail{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));border-radius:9px;padding:10px 12px;overflow-wrap:anywhere}',
      '.dac-sessmodel{padding:7px 0;border-bottom:1px dashed var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-sessmodel:last-child{border-bottom:0;padding-bottom:0}',
      '.dac-badge{display:inline-block;font-size:10.5px;font-weight:500;line-height:1.5;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-pricegrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px}',
      '.dac-priceedit{border:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18));border-radius:10px;padding:10px 12px;margin-bottom:10px}',
      '.dac-priceedit:last-child{margin-bottom:0}',
      /* 开关 */
      '.dac-switch{position:relative;display:inline-flex;align-items:center;width:40px;height:22px;padding:0;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));background:rgba(127,127,127,.25);cursor:pointer;flex:0 0 auto;transition:background .15s ease,border-color .15s ease}',
      '.dac-switch[data-on="1"]{background:var(--dsw-alias-brand-primary,#4c8dff);border-color:var(--dsw-alias-brand-primary,#4c8dff)}',
      '.dac-switch:disabled{opacity:.55;cursor:default}',
      '.dac-switchknob{display:block;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transform:translateX(3px);transition:transform .15s ease}',
      '.dac-switch[data-on="1"] .dac-switchknob{transform:translateX(19px)}',
      /* 分段切换与日历 */
      '.dac-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:9px;background:rgba(127,127,127,.14);border:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-segbtn{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#9aa4b2);border-radius:7px;padding:4px 11px;font-size:12px;font-family:inherit;cursor:pointer;white-space:nowrap}',
      '.dac-segbtn[data-on="1"]{background:var(--dsw-alias-bg-layer-3,#20242b);color:var(--dsw-alias-label-primary,#e8ecf4);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.18)}',
      '.dac-chipbtn{font-family:inherit}',
      '.dac-holcalwrap{display:flex;flex-direction:column;gap:8px}',
      '.dac-holleg{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b2);align-items:center}',
      '.dac-holleg>span{display:inline-flex;align-items:center;gap:5px}',
      '.dac-holdot{display:inline-block;width:10px;height:10px;border-radius:3px}',
      '.dac-holdot[data-kind="holiday"]{background:rgba(255,113,91,.75)}',
      '.dac-holdot[data-kind="extra"]{background:rgba(232,163,61,.75)}',
      '.dac-holdot[data-kind="weekend"]{background:rgba(127,127,127,.32)}',
      '.dac-holtodaydot{display:inline-block;width:12px;height:12px;border-radius:4px;background:#2563eb}',
      '.dac-holcal{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}',
      '.dac-holnav{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 2px}',
      '.dac-holrange{font-size:12px;font-weight:650;min-width:120px;text-align:center;color:var(--dsw-alias-label-primary,#e8ecf4);font-variant-numeric:tabular-nums}',
      '.dac-month{border:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18));border-radius:10px;padding:8px 9px 9px;background:rgba(127,127,127,.035)}',
      '.dac-monthtitle{font-size:12px;font-weight:650;margin-bottom:5px;color:var(--dsw-alias-label-primary,#e8ecf4)}',
      '.dac-monthgrid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;font-size:11px;font-variant-numeric:tabular-nums}',
      '.dac-wd{text-align:center;color:var(--dsw-alias-label-secondary,#9aa4b2);padding:1px 0 3px;font-size:10.5px}',
      '.dac-wdend{opacity:.7}',
      '.dac-day{position:relative;display:flex;align-items:center;justify-content:center;aspect-ratio:1 / 1;min-height:22px;border-radius:6px;color:var(--dsw-alias-label-primary,#e8ecf4);line-height:1;cursor:default}',
      '.dac-dayempty{visibility:hidden}',
      '.dac-day[data-kind="workday"]{color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-day[data-kind="weekend"]{background:rgba(127,127,127,.13);color:var(--dsw-alias-label-secondary,#9aa4b2)}',
      '.dac-day[data-kind="holiday"]{background:rgba(255,113,91,.26);color:var(--dsw-alias-label-primary,#e8ecf4);font-weight:700}',
      '.dac-day[data-kind="extra"]{background:rgba(232,163,61,.24);font-weight:650}',
      '.dac-day[data-kind="extra"]::after{content:"";position:absolute;left:6px;right:6px;bottom:2px;height:2px;border-radius:1px;background:rgba(232,163,61,.9)}',
      /* 「今天」用实心蓝色块 + 白字标出，优先级高于周末 / 法定假日 / 额外闲时的底色。 */
      '.dac-day[data-today="1"]{background:#2563eb;color:#fff;font-weight:700}',
      '.dac-holonly{display:flex;flex-direction:column;gap:8px}',
      '.dac-holgroup{display:flex;align-items:flex-start;gap:10px;padding:7px 0;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(127,127,127,.18))}',
      '.dac-holmonth{flex:0 0 42px;font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary,#e8ecf4);padding-top:3px}',
      '.dac-holitems{display:flex;flex-wrap:wrap;gap:6px}',
      '.dac-holpill{display:inline-flex;align-items:center;font-size:12px;padding:3px 9px;border-radius:7px;background:rgba(255,113,91,.18);border:1px solid rgba(255,113,91,.25);font-variant-numeric:tabular-nums}',
      '.dac-holpill[data-kind="extra"]{background:rgba(232,163,61,.16);border-color:rgba(232,163,61,.3)}',
      '.dac-importbar{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}',
      '.dac-importbar select.dac-input{width:100%;cursor:pointer}',
      '.dac-btn.dac-primary{background:#4c8dff;border-color:#4c8dff;color:#fff}',
      '.dac-btn.dac-primary:hover{background:#3e7ff0}',
      /* 卡片折叠头（抽屉式） */
      '.dac-collhead{display:flex;align-items:center;gap:8px;width:100%;border:none;background:transparent;color:inherit;cursor:pointer;padding:0;text-align:left;font:inherit}',
      '.dac-collhead:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:3px;border-radius:6px}',
      '.dac-collhead:hover .dac-h{color:var(--dsw-alias-label-primary,#e8ecf4)}',
      '.dac-collhead .dac-h{margin:0}',
      '.dac-collsub{font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa4b2);font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dac-collbody{margin-top:10px}',
      '.dac-collhead .dac-chev{transition:transform .15s ease}',
      '.dac-card.dac-collapsed .dac-chev{transform:rotate(-90deg)}',
      '.dac-tblscroll{max-height:440px;overflow:auto}',
      '.dac-tbl thead th{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-layer-1,#161a21)}',
      '.dac-tbl tfoot td{position:sticky;bottom:0;background:var(--dsw-alias-bg-layer-1,#161a21);font-weight:650;color:var(--dsw-alias-label-primary,#e8ecf4);border-top:1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.28));border-bottom:0}',
      '.dac-search{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dac-filters.dac-actions{margin-top:-2px;flex-wrap:wrap}',
    ].join('\n')

    function StyleOnce() {
      return h('style', { 'data-dsh-aliyun-credit': '1' }, CSS)
    }

    /* ---------------------------------------------------------------- 明细页 */

    /* 可折叠卡片：点击标题展开/收起，状态记在 localStorage，刷新页面后保持。
       right 放在标题行右侧（操作按钮），点击它不会触发展开。 */
    function Collapse({ id, title, sub, right, defaultOpen, children }) {
      const key = 'dac-collapse:' + id
      const [open, setOpen] = React.useState(() => {
        try { const v = localStorage.getItem(key); return v === null ? defaultOpen !== false : v === '1' } catch { return defaultOpen !== false }
      })
      React.useEffect(() => { try { localStorage.setItem(key, open ? '1' : '0') } catch { /* 隐私模式忽略 */ } }, [open])
      return h('div', { className: 'dac-card' + (open ? '' : ' dac-collapsed'), 'data-collapse': id },
        h('div', { className: 'dac-collhead', role: 'button', tabIndex: 0, 'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((v) => !v),
          onKeyDown: (e) => {
            if (!e || (e.key !== 'Enter' && e.key !== ' ')) return
            /* 只响应标题栏自身获得焦点时的按键；内部「刷新」等按钮的 Enter 冒泡上来不能折叠卡片。 */
            if (e.target && e.currentTarget && e.target !== e.currentTarget) return
            e.preventDefault && e.preventDefault()
            setOpen((v) => !v)
          } },
          h('span', { className: 'dac-chev dac-caret' }, '▾'),
          h('span', { className: 'dac-h' }, title),
          sub ? h('span', { className: 'dac-collsub' }, sub) : null,
          h('div', { className: 'dac-spacer' }),
          right ? h('span', { onClick: (e) => e && e.stopPropagation && e.stopPropagation() }, right) : null),
        open ? h('div', { className: 'dac-collbody' }, children) : null)
    }

    function DetailView({ payload, loading, error, onRefresh, onGoSettings }) {
      const data = pickData(payload)
      const errors = (payload && payload.errors) || []
      const noCreds = errors.some((e) => e && (e.code === 'NoCredentials' || e.code === 'NoAccounts'))
      const [showAllCoupons, setShowAllCoupons] = React.useState(false)

      if (!data && loading) return h('div', { className: 'dac-empty' }, '正在读取阿里云账单…')
      if (!data && error) return h('div', { className: 'dac-empty' }, '读取失败：' + error)
      if (noCreds) {
        const noAccount = errors.some((e) => e && e.code === 'NoAccounts')
        return h('div', { className: 'dac-card' },
          h('div', { className: 'dac-h' }, noAccount ? '还没有添加阿里云账号' : '还没有配置 AK/SK'),
          h('div', { style: { fontSize: 13, marginBottom: 12 } }, noAccount ? '到设置里添加一个只读 RAM 用户的 AccessKey，之后可以加多个账号随时切换。' : '填写一个只读 RAM 用户的 AccessKey 后即可显示阿里云余额与代金券。'),
          h('div', { className: 'dac-note' }, '需要的权限：AliyunBSSReadOnlyAccess（或 bss:QueryAccountBalance + bss:QueryCashCoupons）。'),
          h('div', { style: { marginTop: 14 } }, h('button', { className: 'dac-btn', onClick: onGoSettings }, '去设置里填写')))
      }
      if (!data) {
        const reason = error || (errors[0] && (errors[0].message || errors[0].code)) || '未知错误'
        return h('div', { className: 'dac-card' },
          h('div', { className: 'dac-h' }, '读取失败'),
          h('div', { style: { fontSize: 13 } }, String(reason)),
          h('div', { style: { marginTop: 14 } }, h('button', { className: 'dac-btn', type: 'button', onClick: onRefresh }, '重试')))
      }

      const coupons = (data && data.coupons) || []
      const groups = (data && data.couponGroups) || []
      const excludedKeys = new Set((data && data.couponExclude) || [])
      const catLabel = (key) => (CATEGORY_LABELS[key] || key || '代金券')
      const used = Math.max(0, num(data.couponNominal) - num(data.couponTotal))
      const nearest = coupons
        .map((c) => c.expiry)
        .filter(Boolean)
        .sort()[0]
      /* 到期提醒：只算还有余额、且 60 天内到期的券。 */
      const expiring = coupons
        .filter((c) => c.expiry && num(c.balance) > 0)
        .map((c) => ({ c, daysLeft: Math.floor((new Date(c.expiry).getTime() - Date.now()) / 86400000) }))
        .filter((x) => Number.isFinite(x.daysLeft) && x.daysLeft <= 60)
        .sort((a, b) => a.daysLeft - b.daysLeft)

      /* 预算一行：已花 / 阈值 + 百分比，超标变红。 */
      const budgetRow = (label, spent, cap, pct, isOver) => h('div', { className: 'dac-kv' },
        h('span', null, label + '已花 ' + fmt(num(spent)) + (num(cap) > 0 ? ' / ' + fmt(num(cap)) : '（未设阈值）')),
        h('span', { style: { color: isOver ? '#e5484d' : 'inherit', fontWeight: isOver ? 600 : 400 } },
          num(cap) > 0 ? String(pct) + '%' + (isOver ? ' 已超' : '') : '—'))

      return h('div', null,
          payload && payload.budgetStatus && (payload.budgetStatus.dayOver || payload.budgetStatus.monthOver)
            ? h('div', { className: 'dac-card', style: { borderColor: '#e5484d' } },
              h('div', { className: 'dac-h', style: { color: '#e5484d' } }, '预算已超'),
              h('div', { style: { fontSize: 13 } },
                (payload.budgetStatus.dayOver ? '今日已花 ' + fmt(num(payload.spend && payload.spend.day)) + '，超过日预算 ' + fmt(num(payload.budget.day)) + '。' : '') +
                (payload.budgetStatus.monthOver ? '本月已花 ' + fmt(num(payload.spend && payload.spend.month)) + '，超过月预算 ' + fmt(num(payload.budget.month)) + '。' : '')))
            : null,
          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-sub' }, '可用合计（券 + 阿里云余额）'),
            h('div', { className: 'dac-total' }, fmt(num(data.total))),
            h('div', { className: 'dac-sub' }, '券 ' + fmt(num(data.couponCounted)) + ' · 阿里云余额 ' + fmt(num(data.cash) + num(data.credit))),
            num(data.excludedCount) > 0
              ? h('div', { className: 'dac-sub', style: { marginTop: 4 } }, '已排除 ' + num(data.excludedCount) + ' 张不计入合计的券：' + fmt(num(data.couponExcluded)) + '（可在设置里调整券类型口径）')
              : null),
          payload && payload.budgetStatus
            ? h('div', { className: 'dac-card' },
              h('div', { className: 'dac-h' }, '预算'),
              budgetRow('今日', payload.spend && payload.spend.day, payload.budget.day, payload.budgetStatus.dayPct, payload.budgetStatus.dayOver),
              budgetRow('本月', payload.spend && payload.spend.month, payload.budget.month, payload.budgetStatus.monthPct, payload.budgetStatus.monthOver),
              h('div', { className: 'dac-note' }, (payload.spend && payload.spend.partial ? '部分日期的账单没有取到，以下花费可能偏小；' : '') + '按账单原价累计（30 分钟刷新）；只提醒，不拦截调用。预算在「设置 → 预算告警」里改。'))
            : null,
          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '账户'),
            kv('现金余额', fmt(num(data.cash))),
            kv('信用额度', fmt(num(data.credit))),
            kv('券余额（计入合计）/ 面值', fmt(num(data.couponCounted)) + ' / ' + fmt(num(data.couponNominal))),
            kv('券余额（全部）', fmt(num(data.couponTotal))),
            kv('券已用', fmt(used)),
            kv('券张数', String(num(data.couponCount))),
            kv('最近到期', nearest ? dayText(nearest) : '—'),
            kv('数据时间', stampText(payload && payload.fetchedAt))),
          groups.length > 0
            ? h('div', { className: 'dac-card' },
              h('div', { className: 'dac-h' }, '券分类'),
              groups.map((g) => h('div', { className: 'dac-kv', key: g.key },
                h('span', null, g.label + '（' + g.count + ' 张）' + (g.excluded ? ' · 不计入' : '')),
                h('span', { style: { opacity: g.excluded ? 0.55 : 1 } }, fmt(num(g.balance))))),
              h('div', { className: 'dac-note' }, '分类按券的说明/适用商品文本识别（阿里云接口未提供券类型字段）；「学生券」是标签不是类型。'))
            : null,
          expiring.length > 0
            ? h('div', { className: 'dac-card' },
              h('div', { className: 'dac-h' }, '券到期提醒（60 天内）'),
              expiring.map(({ c, daysLeft }) => h('div', { className: 'dac-kv', key: String(c.no || c.name) },
                h('span', null, (c.name || c.no || '代金券') + ' · ' + fmt(num(c.balance))),
                h('span', { style: { color: daysLeft <= 30 ? '#e5484d' : '#d9822b', fontVariantNumeric: 'tabular-nums' } },
                  daysLeft < 0 ? '已过期' : daysLeft + ' 天后到期'))),
              h('div', { className: 'dac-note' }, '券到期后余额清零，优先用快到期的。'))
            : null,
          /* 代金券：标题 + 刷新 + 券列表收进同一张可折叠大卡片，每张券是里面的小卡片。 */
          h(Collapse, {
            id: 'detail-coupons',
            title: '代金券',
            sub: coupons.length + ' 张',
            right: h('button', { className: 'dac-btn', type: 'button', onClick: onRefresh }, '刷新'),
          },
            coupons.length === 0
              ? h('div', { className: 'dac-empty' }, '没有可用的代金券')
              : (showAllCoupons ? coupons : coupons.slice(0, 6)).map((c, i) => h('div', { className: 'dac-coupon', key: String(c.no || i), style: excludedKeys.has(c.category) ? { opacity: 0.6 } : null },
                h('div', { className: 'dac-row', style: { flexWrap: 'wrap' } },
                  h('div', { style: { fontWeight: 600, fontSize: 13 } }, c.name || c.no || '代金券'),
                  h('span', { className: 'dac-badge', style: { background: 'rgba(76,141,255,.16)', color: '#4c8dff' } }, catLabel(c.category)),
                  c.student ? h('span', { className: 'dac-badge', style: { background: 'rgba(0,190,130,.16)', color: '#22a06b' } }, '学生券') : null,
                  excludedKeys.has(c.category) ? h('span', { className: 'dac-badge', style: { background: 'rgba(127,127,127,.18)', color: '#9aa4b2' } }, '不计入') : null,
                  h('div', { className: 'dac-spacer' }),
                  h('div', { style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, fmt(num(c.balance)))),
              h('div', { className: 'dac-sub', style: { marginTop: 6 } },
                '面值 ' + fmt(num(c.nominal)) + ' · 失效 ' + dayText(c.expiry) + (c.effective ? ' · 生效 ' + dayText(c.effective) : '')),
              c.products ? h('div', { className: 'dac-sub', style: { marginTop: 2 } }, '适用：' + c.products) : null)),
            coupons.length > 6
              ? h('div', { style: { marginTop: 10 } },
                h('button', { className: 'dac-btn', type: 'button', onClick: () => setShowAllCoupons((v) => !v) },
                  showAllCoupons ? '收起（只看前 6 张）' : '展开全部 ' + coupons.length + ' 张'))
              : null),
        errors.length > 0
          ? h('div', { className: 'dac-note dac-bad' }, errors.map((e) => (e.scope || '') + ':' + (e.code || '') + ' ' + (e.message || '')).join('；'))
          : null)
    }

    function kv(label, value) {
      return h('div', { className: 'dac-kv' }, h('span', null, label), h('span', null, value))
    }

    /** 同一阿里云账号下的 RAM 用户按用户名（label）排序；同名再按 id 保证稳定。 */
    const byRamName = (a, b) => {
      const c = String(a.label || '').localeCompare(String(b.label || ''), 'zh-CN', { numeric: true, sensitivity: 'base' })
      return c || String(a.id || '').localeCompare(String(b.id || ''))
    }

    /** 账号分组：组按阿里云账号标题排序，组内 RAM 用户按用户名排序（设置页「显示更多」弹窗用）。 */
    function sortedAccountGroups(list) {
      const groups = groupByAccount(list)
      for (const g of groups) g.items.sort(byRamName)
      return groups.sort((a, b) => accountTitle(a).localeCompare(accountTitle(b), 'zh-CN', { numeric: true }))
    }

    const HOL_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

    /** 本地实际日期的 YYYY-MM-DD（日历里的「今天」以此为准）。 */
    const localDateKey = (d) => {
      const now = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date()
      return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
    }
    /** 紧凑日历默认季度起点：包含当前月份的那个季度，起点为 1 / 4 / 7 / 10 月。 */
    const holidayDefaultStart = () => Math.floor(new Date().getMonth() / 3) * 3 + 1

    /** 把某年的法定放假日 + 额外闲时日排成 12 个月的周历（周一为每周第一天）。 */
    function holidayCalendarMonths(year, holidayDays, extraDays) {
      const holidays = new Set(Array.isArray(holidayDays) ? holidayDays : [])
      const extras = new Set((Array.isArray(extraDays) ? extraDays : []).filter((d) => typeof d === 'string' && d.startsWith(year + '-')))
      const out = []
      for (let month = 1; month <= 12; month += 1) {
        const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
        const offset = (first + 6) % 7
        const total = new Date(Date.UTC(year, month, 0)).getUTCDate()
        const cells = []
        for (let i = 0; i < offset; i += 1) cells.push(null)
        for (let day = 1; day <= total; day += 1) {
          const key = year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0')
          const dow = (offset + day - 1) % 7
          const kind = holidays.has(key) ? 'holiday' : (extras.has(key) ? 'extra' : ((dow === 5 || dow === 6) ? 'weekend' : 'workday'))
          const why = kind === 'holiday' ? '法定放假日 · 全天闲时' : kind === 'extra' ? '额外闲时（手动添加）' : kind === 'weekend' ? '周末 · 全天闲时' : '工作日 · 忙时 09:00–12:00、14:00–18:00'
          cells.push({ day, key, dow, kind, tip: key + ' 周' + HOL_WEEKDAYS[dow] + ' · ' + why })
        }
        out.push({ month, label: month + ' 月', cells })
      }
      return out
    }

    /** 只列出放假的日期：法定放假日和额外闲时，按月份分组。 */
    function holidayOnlyGroups(year, holidayDays, extraDays) {
      const groups = []
      const seen = new Set()
      const all = []
      for (const d of (Array.isArray(holidayDays) ? holidayDays : [])) if (typeof d === 'string' && d.startsWith(year + '-') && !seen.has(d)) { seen.add(d); all.push({ key: d, kind: 'holiday' }) }
      for (const d of (Array.isArray(extraDays) ? extraDays : [])) if (typeof d === 'string' && d.startsWith(year + '-') && !seen.has(d)) { seen.add(d); all.push({ key: d, kind: 'extra' }) }
      all.sort((a, b) => a.key.localeCompare(b.key))
      for (const item of all) {
        const month = Number(item.key.slice(5, 7))
        const day = Number(item.key.slice(8, 10))
        const dow = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7
        let group = groups.find((g) => g.month === month)
        if (!group) { group = { month, label: month + ' 月', items: [] }; groups.push(group) }
        group.items.push({ key: item.key, kind: item.kind, text: month + ' 月 ' + day + ' 日 · 周' + HOL_WEEKDAYS[dow], tip: item.kind === 'holiday' ? '法定放假日（全天闲时）' : '额外闲时（手动添加）' })
      }
      return groups
    }

    /** 简单的居中弹窗（自绘，不依赖宿主组件）；Esc 或点遮罩关闭。 */
    function Modal({ title, onClose, children, footer, small, wide }) {
      React.useEffect(() => {
        const onKey = (e) => { if (e && e.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      return h('div', {
        className: 'dac-modal',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        onMouseDown: (e) => { if (e.target === e.currentTarget) onClose() },
      },
        h('div', { className: 'dac-dialog' + (small ? ' dac-dialog-sm' : '') + (wide ? ' dac-dialog-wide' : '') },
          h('div', { className: 'dac-dialog-head' },
            h('div', { className: 'dac-dialog-title' }, title),
            h('button', { className: 'dac-iconbtn', type: 'button', title: '关闭', 'aria-label': '关闭', onClick: onClose }, '✕')),
          h('div', { className: 'dac-dialog-body' }, children),
          footer ? h('div', { className: 'dac-dialog-foot' }, footer) : null))
    }

    /* ---------------------------------------------------------------- 设置页 */

    function SettingsView() {
      const st = useStore()
      const accs = useAccounts()
      /* 闲忙时状态由 host 现算后随 accounts payload 下发 */
      const sch = (accs && accs.schedule) || null
      const [form, setForm] = React.useState({ label: '', ak: '', sk: '' })
      const [editing, setEditing] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      /* 每个账号卡片单独的测试结果：卡片内联显示，不挤到下方表单区 */
      const [tests, setTests] = React.useState({})
      /* 弹窗：null | 'accounts'（全部账号）| 'add'（添加）| 'edit'（编辑） */
      const [modal, setModal] = React.useState(null)
      const [accFilter, setAccFilter] = React.useState('all')
      /* 预算阈值：本地草稿，点「保存预算」才写回 host */
      const bIni = (accs && accs.prefs && accs.prefs.budget) || { day: 0, month: 0 }
      const [bDay, setBDay] = React.useState(bIni.day ? String(bIni.day) : '')
      const [bMon, setBMon] = React.useState(bIni.month ? String(bIni.month) : '')
      /* 额外假日：本地草稿（一行一个 YYYY-MM-DD），点「保存」才写回 host */
      const exIni = (accs && accs.prefs && accs.prefs.schedule && accs.prefs.schedule.extraHolidays) || []
      const [exText, setExText] = React.useState(exIni.join('\n'))
      /* 用量统计起点：空 = 自动（安装次日 00:00） */
      const [usDate, setUsDate] = React.useState(((accs && accs.prefs && accs.prefs.usageStart) || ''))
      React.useEffect(() => {
        setUsDate((accs && accs.prefs && accs.prefs.usageStart) || '')
      }, [accs && accs.prefs && accs.prefs.usageStart])
      /* 排除的来源：按 provider 名子串匹配，默认排除 workbuddy（WorkBuddy 积分反代）。
         逐条添加（可反复添加多次），列表默认只显示前 3 条，其余点「显示更多」展开。 */
      const [exList, setExList] = React.useState((accs && accs.prefs && accs.prefs.excludeProviders) || [])
      const [exNew, setExNew] = React.useState('')
      const [exShowAll, setExShowAll] = React.useState(false)
      const [exEditKey, setExEditKey] = React.useState('')
      const [exEditVal, setExEditVal] = React.useState('')
      React.useEffect(() => {
        setExList(((accs && accs.prefs && accs.prefs.excludeProviders) || []).slice())
      }, [accs && accs.prefs && accs.prefs.excludeProviders && accs.prefs.excludeProviders.join(',')])
      const saveExList = (list, msg) => {
        const next = []
        for (const v of list) {
          const s = String(v == null ? '' : v).trim().toLowerCase()
          if (s && !next.includes(s) && next.length < 20) next.push(s)
        }
        setExList(next)
        return run({ action: 'prefs', excludeProviders: next }, msg)
      }
      const addEx = () => {
        const s = String(exNew || '').trim().toLowerCase()
        if (!s) return
        if (exList.includes(s)) { setExNew(''); return }
        setExNew('')
        saveExList(exList.concat([s]), '已添加排除来源：' + s)
      }
      const removeEx = (s) => saveExList(exList.filter((x) => x !== s), '已移除排除来源：' + s)
      /* 用量页默认口径：true=默认只看阿里云，false=默认全部云 */
      const [cloudDef, setCloudDef] = React.useState(!!(accs && accs.prefs && accs.prefs.usageCloudDefault !== false))
      /* 节假日年度表：外部文件按年覆盖内置表；导入弹窗内先解析预览再保存 */
      const [hOn, setHOn] = React.useState(false)
      const [hYear, setHYear] = React.useState(String(new Date().getFullYear() + 1))
      const [hText, setHText] = React.useState('')
      const [hPrev, setHPrev] = React.useState(null)
      /* 解析与保存各用各的 busy：解析时保存按钮不能误显示「保存中…」，两个请求也不能互相覆盖。 */
      const [hParseBusy, setHParseBusy] = React.useState(false)
      const [hSaveBusy, setHSaveBusy] = React.useState(false)
      /* 年度表视图：日历 / 只看放假日期；selected 年份默认当前年，导入保存后跳到那一年。 */
      const [holView, setHolView] = React.useState('calendar')
      const [holYearPicked, setHolYearPicked] = React.useState(null)
      /* 紧凑日历：每行一个季度（连续三个月），从当前月份所在季度开始；holAll 控制全年弹窗。 */
      const [holMonthStart, setHolMonthStart] = React.useState(() => holidayDefaultStart())
      const [holAll, setHolAll] = React.useState(false)
      /* 用户手动翻过年份/季度后不再自动跟随；点「今天」恢复自动定位。 */
      const [holManual, setHolManual] = React.useState(false)
      const todayMonthIndex = new Date().getMonth()
      React.useEffect(() => {
        if (!holManual) setHolMonthStart(holidayDefaultStart())
      }, [todayMonthIndex, holManual])
      React.useEffect(() => {
        setCloudDef(!!(accs && accs.prefs && accs.prefs.usageCloudDefault !== false))
      }, [accs && accs.prefs && accs.prefs.usageCloudDefault])
      React.useEffect(() => {
        const list = (accs && accs.prefs && accs.prefs.schedule && accs.prefs.schedule.extraHolidays) || []
        setExText(list.join('\n'))
      }, [accs && accs.prefs && accs.prefs.schedule && accs.prefs.schedule.extraHolidays.join(',')])
      React.useEffect(() => {
        const b = (accs && accs.prefs && accs.prefs.budget) || { day: 0, month: 0 }
        setBDay(b.day ? String(b.day) : '')
        setBMon(b.month ? String(b.month) : '')
      }, [accs && accs.prefs && accs.prefs.budget && accs.prefs.budget.day, accs && accs.prefs && accs.prefs.budget && accs.prefs.budget.month])

      const post = (body) => fetch(SETTINGS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      }).then((r) => r.json())

      const run = (body, okText) => {
        setBusy(true)
        setMsg(null)
        post(body)
          .then((out) => {
            if (!out || !out.ok) {
              setMsg({ ok: false, text: (out && out.error) || '操作失败' })
              return null
            }
            setMsg({ ok: true, text: okText })
            setEditing(null)
            setForm({ label: '', ak: '', sk: '' })
            /* 添加/编辑成功后关闭弹窗；成功提示留在设置页的账号卡里。 */
            if (body.action === 'add' || body.action === 'update') setModal((m) => (m === 'add' || m === 'edit' ? null : m))
              return loadAccounts(true).then(() => {
                if (body.action === 'add' && out.added && body.activate === true) { ui.accountId = out.added.id; load(true) }
                else if (body.action === 'activate') { ui.accountId = body.id; load(true) }
                else if (body.action === 'prefs' || body.action === 'remove' || body.action === 'update') load(true)
              })
          })
          .catch((err) => setMsg({ ok: false, text: String((err && err.message) || err) }))
          .then(() => setBusy(false))
      }

      const openAll = () => { setAccFilter('all'); setModal('accounts') }
      /* 节假日导入：先解析预览（holiday-parse），确认后再写文件（holiday-import）。 */
      const holidayYears = (accs && accs.holidays && accs.holidays.years) || []
      /* 可用年份以 accs.holidays 为准（不依赖 sch.holidayYears，宿主版本不同也能正常显示）。 */
      const holidayYearNums = (holidayYears.length ? holidayYears.map((y) => y.year) : ((sch && sch.holidayYears) || []))
      const holidayExtNums = holidayYears.filter((y) => y.external).map((y) => y.year)
      /* 年度默认值与「今天」都用浏览器当前实际年份，避免跨年/跨时区时描圈与默认年度不一致。 */
      const holidayNowYear = new Date().getFullYear()
      const holidayShownYear = (holYearPicked != null && holidayYears.some((y) => y.year === holYearPicked))
        ? holYearPicked
        : (holidayYears.some((y) => y.year === holidayNowYear) ? holidayNowYear : (holidayYears.length ? holidayYears[holidayYears.length - 1].year : null))
      const holidayShownEntry = holidayYears.find((y) => y.year === holidayShownYear) || null
      const holidaySavedExtras = (accs && accs.prefs && accs.prefs.schedule && accs.prefs.schedule.extraHolidays) || []
      const holidayYearOrder = holidayYears.map((y) => y.year).slice().sort((a, b) => a - b)
      const pickHolidayYear = (year) => {
        setHolYearPicked(year)
        setHolMonthStart(year === holidayNowYear ? holidayDefaultStart() : 1)
        /* 点回当前年视为回到今天所在年度，恢复自动跟随；翻其他年份/季度才固定住窗口。 */
        setHolManual(year !== holidayNowYear)
      }
      /** 按整季度翻页：每次 ±3 个月，窗口只会是 1–3 / 4–6 / 7–9 / 10–12 月。 */
      const moveHolidayQuarters = (delta) => {
        setHolManual(true)
        const next = holMonthStart + delta * 3
        if (next >= 1 && next <= 10) { setHolMonthStart(next); return }
        const at = holidayYearOrder.indexOf(holidayShownYear)
        if (next > 10 && at >= 0 && at < holidayYearOrder.length - 1) {
          setHolYearPicked(holidayYearOrder[at + 1])
          setHolMonthStart(1)
        } else if (next < 1 && at > 0) {
          setHolYearPicked(holidayYearOrder[at - 1])
          setHolMonthStart(10)
        }
      }
      /** 回到今天：清掉手动选年，恢复默认年度与包含当前实际月份的季度窗口。 */
      const backToHolidayToday = () => {
        setHolYearPicked(null)
        setHolMonthStart(holidayDefaultStart())
        setHolManual(false)
        setHolAll(false)
      }
      const openHoliday = (year) => {
        /* 从顶部「导入节假日」进来时留空：解析时从通知标题自动识别年份，避免默认明年造成误存。 */
        setHYear(year ? String(year) : '')
        setHText('')
        setHPrev(null)
        setMsg(null)
        setHOn(true)
      }
      const parseHoliday = () => {
        setHParseBusy(true)
        setMsg(null)
        const asked = String(hYear || '').trim()
        post({ action: 'holiday-parse', year: asked ? Number(asked) : null, text: hText })
          .then((out) => {
            if (!out || !out.ok) { setMsg({ ok: false, text: (out && out.error) || '解析失败' }); return }
            setHPrev(out)
            /* 年份栏回填为实际采用的年份（可能是从通知标题识别出来的）。 */
            if (out.year) setHYear(String(out.year))
            if (!out.count) setMsg({ ok: false, text: '没有解析到日期：' + ((out.warnings && out.warnings[0]) || '请检查格式') })
            else setMsg(null)
          })
          .catch((err) => setMsg({ ok: false, text: String((err && err.message) || err) }))
          .then(() => setHParseBusy(false))
      }
      const saveHoliday = () => {
        setHSaveBusy(true)
        setMsg(null)
        const body = { action: 'holiday-import', text: hText }
        if (hPrev && hPrev.year && hPrev.days && hPrev.days.length) {
          /* 预览确认过的年份/日期优先，避免刚解析完年份栏状态还没刷新时提交旧值。 */
          body.year = Number(hPrev.year)
          body.dates = hPrev.days
        } else {
          const asked = String(hYear || '').trim()
          if (asked) body.year = Number(asked)
        }
        post(body)
          .then((out) => {
            if (!out || !out.ok) { setMsg({ ok: false, text: (out && out.error) || '保存失败' }); return null }
            setMsg({ ok: true, text: '已保存 ' + out.year + ' 年节假日：' + out.count + ' 天' })
            setHOn(false)
            setHPrev(null)
            setHText('')
            setHolYearPicked(Number(out.year))
            setHolMonthStart(Number(out.year) === holidayNowYear ? holidayDefaultStart() : 1)
            setHolManual(true)
            setHolView('calendar')
            return loadAccounts(true)
          })
          .catch((err) => setMsg({ ok: false, text: String((err && err.message) || err) }))
          .then(() => setHSaveBusy(false))
      }
      const removeHolidayYear = (year) => {
        post({ action: 'holiday-remove', year })
          .then((out) => {
            if (!out || !out.ok) { setMsg({ ok: false, text: (out && out.error) || '删除失败' }); return null }
            setMsg({ ok: true, text: '已删除 ' + year + ' 年的外部节假日' })
            return loadAccounts(true)
          })
          .catch((err) => setMsg({ ok: false, text: String((err && err.message) || err) }))
      }
      const openAdd = () => { setEditing(null); setForm({ label: '', ak: '', sk: '' }); setMsg(null); setModal('add') }
      const startEdit = (a) => { setEditing(a.id); setForm({ label: a.label || '', ak: '', sk: '' }); setMsg(null); setModal('edit') }
      /** 关闭弹窗并丢弃未提交的草稿；失败提示一并清掉，成功提示保留在页面上。 */
      const closeModal = () => {
        setModal(null)
        setEditing(null)
        setForm({ label: '', ak: '', sk: '' })
        setMsg((m) => (m && !m.ok ? null : m))
      }

      const editOrig = editing ? accs.list.find((a) => a.id === editing) : null
      const changed = editing
        ? (form.label.trim() !== String((editOrig && editOrig.label) || '') || form.ak.trim() !== '' || form.sk.trim() !== '')
        : (form.ak.trim() !== '' && form.sk.trim() !== '')
      const canSubmit = !busy && changed

      const submit = () => {
        if (editing) {
          run({ action: 'update', id: editing, label: form.label.trim(), ak: form.ak.trim() || undefined, sk: form.sk.trim() || undefined }, '已保存')
          return
        }
        run({ action: 'add', label: form.label.trim(), ak: form.ak.trim(), sk: form.sk.trim(), activate: accs.list.length === 0 }, '已校验并添加')
      }

      const testOne = (id) => {
        setBusy(true)
        setTests((prev) => ({ ...prev, [id]: { pending: true, ok: null, text: '测试中…' } }))
        post({ action: 'test', id })
          .then((out) => {
            const who = out && out.identity ? [out.identity.alias, out.identity.userName].filter(Boolean).join(' / ') : ''
            setTests((prev) => ({
              ...prev,
              [id]: { pending: false, ok: !!(out && out.ok), text: out && out.ok ? ('连接正常' + (who ? ' · ' + who : '')) : ('失败：' + ((out && out.error) || '未知')) },
            }))
            return loadAccounts(true)
          })
          .catch((err) => setTests((prev) => ({ ...prev, [id]: { pending: false, ok: false, text: String((err && err.message) || err) } })))
          .then(() => setBusy(false))
      }

      const atLimit = accs.list.length >= accs.maxAccounts

      /** 单个 RAM 用户卡片：设置页默认只渲染当前这张，弹窗里渲染全部。 */
      const accountCard = (a) => h('div', { key: a.id, className: 'dac-acct' },
        h('div', { className: 'dac-row', style: { flexWrap: 'wrap' } },
          h('div', { style: { fontWeight: 600 } }, a.label || '未命名账号'),
          a.active ? h('span', { className: 'dac-badge' }, '当前') : null,
          a.lastTestOk === false ? h('span', { className: 'dac-badge', style: { background: 'rgba(224,85,97,.16)', color: '#e05561' } }, '上次失败') : null,
          h('div', { className: 'dac-spacer' }),
          a.active ? null : h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => run({ action: 'activate', id: a.id }, '已设为当前') }, '设为当前')),
        h('div', { className: 'dac-sub', style: { marginTop: 4 } },
          'RAM 用户 · 归属 ' + (a.alias ? a.alias + '（' + (a.accountId || '未识别') + '）' : (a.accountId ? '账号 ' + a.accountId : '未识别账号'))
          + ' · ' + (a.hasAk && a.hasSk ? 'AccessKey 已保存' : 'AccessKey 未保存')),
        h('div', { className: 'dac-row', style: { marginTop: 8, gap: 8, flexWrap: 'wrap' } },
          h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => testOne(a.id) }, tests[a.id] && tests[a.id].pending ? '测试中…' : '测试'),
          h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => startEdit(a) }, '编辑'),
          h('button', {
            className: 'dac-btn',
            type: 'button',
            disabled: busy,
            onClick: () => { if (!window.confirm('删除账号「' + (a.label || '未命名账号') + '」？')) return; run({ action: 'remove', id: a.id }, '已删除') },
          }, '删除'),
          tests[a.id]
            ? h('span', {
              className: 'dac-sub ' + (tests[a.id].pending ? '' : (tests[a.id].ok ? 'dac-ok' : 'dac-bad')),
              style: { marginLeft: 4 },
            }, tests[a.id].text)
            : null))

      const allGroups = sortedAccountGroups(accs.list)
      const currentAccount = accs.list.find((a) => a.active) || (ui.accountId && accs.list.find((a) => a.id === ui.accountId)) || accs.list[0] || null

      return h('div', null,
        h('div', { className: 'dac-card' },
          h('div', { className: 'dac-row', style: { marginBottom: 10, flexWrap: 'wrap' } },
            h('div', { className: 'dac-h', style: { margin: 0 } }, '阿里云账号 / RAM 用户'),
            h('div', { className: 'dac-spacer' }),
            h('div', { className: 'dac-sub' }, accs.list.length + ' / ' + accs.maxAccounts + ' 个 RAM 用户'),
            h('button', { className: 'dac-btn', type: 'button', disabled: !accs.list.length, onClick: openAll, title: '弹窗查看全部阿里云账号与 RAM 用户' }, '显示更多'),
            h('button', { className: 'dac-btn', type: 'button', disabled: busy || atLimit, onClick: openAdd, title: atLimit ? '已达到最多 ' + accs.maxAccounts + ' 个账号' : '通过弹窗添加只读 RAM 用户凭据' }, '添加 RAM 用户')),
          accs.list.length === 0
            ? h('div', { className: 'dac-empty' }, '还没有账号，点击右上角「添加 RAM 用户」添加一个')
            : h('div', null,
                accountCard(currentAccount),
                accs.list.length > 1
                  ? h('div', { className: 'dac-note', style: { marginTop: 8 } }, '默认只显示当前 RAM 用户；点击「显示更多」可查看全部 ' + accs.list.length + ' 个，或按阿里云账号筛选。')
                  : null),
          h('div', { className: 'dac-note' }, '这里是「RAM 用户 + AccessKey」：同一个阿里云账号下可以有多个 RAM 用户，各配一条只读（AliyunBSSReadOnlyAccess）凭据，查看时按阿里云账号分组选择。密钥存在 DSH 凭据服务里，界面不显示 AK；名称留空会自动识别 RAM 用户名。'),
          msg ? h('div', { className: 'dac-note ' + (msg.ok ? 'dac-ok' : 'dac-bad') }, msg.text) : null,
          (st.payload && st.payload.errors || []).length > 0
            ? h('div', { className: 'dac-note dac-bad' }, st.payload.errors.map((e) => (e.code || '') + ' ' + (e.message || '')).join('；'))
            : null),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '券类型口径'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } }, '勾选的券类型计入「可用合计」；不勾的仍会列在明细里并标注「不计入」。默认不计入满减券（需要满额才能用）。'),
            (accs.couponCategories && accs.couponCategories.length ? accs.couponCategories : [{ key: 'voucher', label: '代金券' }, { key: 'fulldiscount', label: '满减券' }, { key: 'discount', label: '折扣券' }])
              .map((c) => {
                const excluded = ((accs.prefs && accs.prefs.couponExclude) || []).includes(c.key)
                return h('label', { key: c.key, className: 'dac-row', style: { gap: 8, padding: '6px 0', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: !excluded,
                    disabled: busy,
                    onChange: () => {
                      const cur = new Set((accs.prefs && accs.prefs.couponExclude) || [])
                      if (excluded) cur.delete(c.key)
                      else cur.add(c.key)
                      run({ action: 'prefs', couponExclude: Array.from(cur) }, '统计口径已更新')
                    },
                  }),
                  h('span', { style: { fontSize: 13 } }, c.label + '（' + (excluded ? '不计入合计' : '计入合计') + '）'))
              })),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '用量统计起点'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } },
              '只统计这个日期之后的模型调用。留空 = 自动：插件首次运行次日 00:00 起算，装插件之前的历史会话一律不计入，避免历史大额用量把数字冲高。'),
            h('div', { className: 'dac-row', style: { gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' } },
              h('div', { className: 'dac-field', style: { marginBottom: 0, flex: '0 0 200px' } },
                h('label', { className: 'dac-label' }, '起始日期'),
                h('input', { className: 'dac-input', type: 'date', value: usDate, disabled: busy, onChange: (e) => setUsDate(e.target.value) })),
              h('button', { className: 'dac-btn', disabled: busy, onClick: () => run({ action: 'prefs', usageStart: usDate }, '统计起点已保存') }, '保存起点'),
              h('button', { className: 'dac-btn', disabled: busy || !usDate, onClick: () => setUsDate('') }, '改回自动')),
            h('div', { className: 'dac-note', style: { marginTop: 8 } },
              '当前生效：' + ((accs && accs.usageStartEffective) || '—') + (accs && accs.prefs && accs.prefs.usageStart ? '（手动：当天 00:00 起）' : '（自动：插件首次运行的精确时刻起）'))),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '排除的来源'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } },
              '这些来源的模型调用不计入用量与费用统计（只影响本页统计，账单与余额不变）。按来源名做包含匹配，不区分大小写；例如填 workbuddy 会同时排除 workbuddy-global。一次填一个，点「添加」后可以继续添加；点已添加的来源可以改名，点 × 删除；超过 5 个点「显示更多」。'),
            h('div', { className: 'dac-row', style: { gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' } },
              h('div', { className: 'dac-field', style: { marginBottom: 0, flex: '1 1 320px' } },
                h('label', { className: 'dac-label' }, '来源关键字'),
                h('input', {
                  className: 'dac-input', type: 'text', value: exNew, disabled: busy, placeholder: 'workbuddy',
                  onChange: (e) => setExNew(e.target.value),
                  onKeyDown: (e) => { if (e && e.key === 'Enter') { e.preventDefault && e.preventDefault(); addEx() } },
                })),
              h('button', { className: 'dac-btn', disabled: busy || !String(exNew || '').trim(), onClick: addEx }, '添加'),
              h('button', { className: 'dac-btn', disabled: busy, onClick: () => saveExList(['workbuddy'], '已恢复默认（排除 workbuddy）') }, '恢复默认')),
            (function renderExList() {
              if (!exList.length) return h('div', { className: 'dac-note', style: { marginTop: 8 } }, '当前没有排除任何来源，用量统计会包含全部 provider。')
              const shown = exShowAll ? exList : exList.slice(0, 5)
              const saveEdit = (oldKey) => {
                const v = String(exEditVal || '').trim().toLowerCase()
                setExEditKey('')
                if (!v || v === oldKey) return
                saveExList(exList.map((x) => (x === oldKey ? v : x)), '已修改排除来源：' + oldKey + ' → ' + v)
              }
              return h('div', { className: 'dac-row', style: { gap: 8, flexWrap: 'wrap', marginTop: 10, alignItems: 'center' } },
                shown.map((s) => (exEditKey === s
                  ? h('span', { key: s, className: 'dac-chip', 'data-on': '1', style: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 6px' } },
                    h('input', {
                      className: 'dac-input', type: 'text', value: exEditVal, disabled: busy, autoFocus: true,
                      style: { width: 130, padding: '2px 6px', fontSize: 12 },
                      onChange: (e) => setExEditVal(e.target.value),
                      onKeyDown: (e) => {
                        if (!e) return
                        if (e.key === 'Enter') { e.preventDefault && e.preventDefault(); saveEdit(s) }
                        if (e.key === 'Escape') { setExEditKey('') }
                      },
                    }),
                    h('span', { role: 'button', tabIndex: 0, title: '确定', style: { cursor: 'pointer', fontWeight: 600, color: '#4c8dff' }, onClick: () => saveEdit(s) }, '✓'))
                  : h('span', { key: s, className: 'dac-chip', 'data-on': '1', style: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 8px' } },
                    h('span', {
                      role: 'button', tabIndex: 0, title: '点击修改 ' + s, style: { cursor: 'text' },
                      onClick: () => { if (!busy) { setExEditKey(s); setExEditVal(s) } },
                      onKeyDown: (e) => { if (e && e.key === 'Enter' && !busy) { setExEditKey(s); setExEditVal(s) } },
                    }, s),
                    h('span', {
                      role: 'button', tabIndex: 0, title: '移除 ' + s, style: { cursor: 'pointer', opacity: 0.7, fontWeight: 600 },
                      onClick: () => { if (!busy) removeEx(s) },
                      onKeyDown: (e) => { if (e && e.key === 'Enter' && !busy) removeEx(s) },
                    }, '×')))),
                exList.length > 5
                  ? h('button', {
                    className: 'dac-btn dac-btnmini', type: 'button', disabled: busy,
                    onClick: () => setExShowAll((v) => !v),
                  }, exShowAll ? '收起' : '显示更多（共 ' + exList.length + ' 个）')
                  : null,
                h('span', { className: 'dac-sub' }, '共 ' + exList.length + ' 个'))
            })()),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '用量页默认口径'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } },
              '打开后，用量页默认「云归属 = 阿里云」，只统计阿里云渠道的调用；关闭则默认「全部云」。仅影响用量页的初始筛选，随时可在页面上切换。'),
            h('div', { className: 'dac-row', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dac-row', style: { gap: 8, cursor: 'pointer', marginBottom: 0 } },
                h('input', {
                  type: 'checkbox', checked: cloudDef, disabled: busy,
                  onChange: (e) => { const v = e.target.checked; setCloudDef(v); run({ action: 'prefs', usageCloudDefault: v }, v ? '用量页默认只统计阿里云' : '用量页默认统计全部云') },
                }),
                h('span', { style: { fontSize: 13 } }, '默认只统计阿里云（关闭 = 默认全部云）')),
              h('span', { className: 'dac-sub' }, '当前：' + (cloudDef ? '默认只统计阿里云' : '默认全部云')))),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '预算告警'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } }, '按「账单原价累计」算本月已花（30 分钟刷新一次）。填 0 或留空=关闭该项。超标后侧栏那行会变色，明细页顶部也会提示。这里只能提醒，拦不住模型调用。'),
            h('div', { className: 'dac-row', style: { gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' } },
              h('div', { className: 'dac-field', style: { marginBottom: 0, flex: '0 0 160px' } },
                h('label', { className: 'dac-label' }, '日预算（元）'),
                h('input', { className: 'dac-input', type: 'number', min: 0, step: 1, value: bDay, onChange: (e) => setBDay(e.target.value), placeholder: '0 = 关闭' })),
              h('div', { className: 'dac-field', style: { marginBottom: 0, flex: '0 0 160px' } },
                h('label', { className: 'dac-label' }, '月预算（元）'),
                h('input', { className: 'dac-input', type: 'number', min: 0, step: 10, value: bMon, onChange: (e) => setBMon(e.target.value), placeholder: '0 = 关闭' })),
              h('button', { className: 'dac-btn', disabled: busy, onClick: () => run({ action: 'prefs', budget: { day: Number(bDay) || 0, month: Number(bMon) || 0 } }, '预算已更新') }, '保存预算')),
            st.payload && st.payload.spend
              ? h('div', { className: 'dac-note', style: { marginTop: 8 } }, '本月已花 ' + fmt(num(st.payload.spend.month)) + '（' + st.payload.spend.monthFrom + ' ~ ' + st.payload.spend.monthTo + '），今日 ' + fmt(num(st.payload.spend.day)) + (st.payload.spend.errors && st.payload.spend.errors.length ? '（部分日期读取失败）' : ''))
              : null),

          h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '侧栏显示'),
            h('div', { className: 'dac-note', style: { marginBottom: 10 } }, '打开后，侧栏那一行显示「第三方余额」和可用余额金额；关闭后只保留图标入口，不再显示文字和金额，点击图标仍可打开本页。'),
            (function sidebarToggle() {
              const on = ((accs.prefs && accs.prefs.layout) || 'standard') !== 'icon'
              return h('div', { className: 'dac-row', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
                h('button', {
                  type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': '侧栏显示余额',
                  className: 'dac-switch', 'data-on': on ? '1' : '0', disabled: busy, title: '切换侧栏是否显示余额',
                  onClick: () => run({ action: 'prefs', layout: on ? 'icon' : 'standard' }, on ? '已关闭侧栏余额显示' : '已开启侧栏余额显示'),
                }, h('span', { className: 'dac-switchknob', 'aria-hidden': 'true' })),
                h('span', { style: { fontSize: 13 } }, '显示余额'),
                h('span', { className: 'dac-sub' }, on ? '当前：开（图标 +「第三方余额」+ 金额）' : '当前：关（仅图标入口）'))
            })()),

          h('div', { className: 'dac-card', 'data-card': 'schedule-holiday' },
            h('div', { className: 'dac-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
              h('div', { className: 'dac-h', style: { margin: 0 } }, '闲时 / 忙时与节假日'),
              h('button', { className: 'dac-btn', type: 'button', disabled: busy, title: '粘贴国务院节假日通知原文，导入或更新某一年的放假日', onClick: () => openHoliday() }, '导入节假日')),
            h('div', { className: 'dac-note', style: { marginTop: 8 } },
              '忙时（原价）：工作日 09:00–12:00、14:00–18:00（每天 7 小时）。其余全部时间、周末（含调休补班日）与法定节假日全天按闲时（5 折）计费。'),
            sch && sch.summary ? h('div', { className: 'dac-note', style: { marginTop: 6 } }, '\u2139 ' + sch.summary) : null,
            periodText(sch) ? h('div', { className: 'dac-note', style: { marginTop: 4 } }, '\u23f1 ' + periodText(sch)) : null,
            h('div', { className: 'dac-note', style: { marginTop: 10, opacity: 0.7 } },
              holidayYearNums.length
                ? ('可用节假日：' + holidayYearNums.join(' / ') + ' 年'
                  + (holidayExtNums.length ? '（其中 ' + holidayExtNums.join(' / ') + ' 年来自外部年度表）' : '（内置表）')
                  + '。')
                : '正在读取节假日年度表…'),
            !sch || sch.yearCovered !== false
              ? null
              : h('div', { className: 'dac-note', style: { color: '#e8a33d', marginTop: 6 } }, '\u26a0 当前年份（' + sch.dateKey.slice(0, 4) + '）的节假日数据还没内置，可能把法定节假日误算成忙时。'),
            h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid rgba(127,127,127,.18)' } },
              h('div', { className: 'dac-row', style: { alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 } },
                h('div', { className: 'dac-h', style: { margin: 0 } }, '节假日年度表'),
                h('div', { className: 'dac-seg', role: 'tablist', 'aria-label': '节假日年度表视图' },
                  [['calendar', '日历'], ['holidays', '仅看节假日']].map(([key, label]) => h('button', {
                    key, type: 'button', role: 'tab', 'aria-selected': holView === key ? 'true' : 'false', 'data-on': holView === key ? '1' : '0',
                    className: 'dac-segbtn', onClick: () => { setHolView(key); if (key !== 'calendar') setHolAll(false) },
                  }, label)))),
              h('div', { className: 'dac-note' },
                '内置表覆盖 2026–2027 年；国务院办公厅一般每年 11 月前后公布次年安排。点右上角「导入节假日」粘贴通知原文，保存后该年整年覆盖内置表；每年 11 月 20 日会提醒更新。'),
              holidayYears.length > 0
                ? h('div', { style: { marginTop: 8 } }, holidayYears.map((y) => h('div', {
                    key: y.year,
                    className: 'dac-row',
                    style: { gap: 8, alignItems: 'center', padding: '6px 0', borderTop: '1px solid rgba(127,127,127,.15)' },
                  },
                    h('button', {
                      type: 'button', className: 'dac-chip dac-chipbtn', title: '查看 ' + y.year + ' 年', 'aria-pressed': holidayShownYear === y.year ? 'true' : 'false',
                      'data-on': holidayShownYear === y.year ? '1' : '0', onClick: () => pickHolidayYear(y.year),
                    }, y.year + ' 年'),
                    h('span', { className: 'dac-sub' }, y.external
                      ? ((y.days && y.days.length ? y.days.length : y.count) + ' 天 · 外部' + (y.docNo ? (' · ' + y.docNo) : ''))
                      : ((y.days && y.days.length ? y.days.length + ' 天 · ' : '') + '内置')),
                    h('div', { className: 'dac-spacer' }),
                    y.external ? h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => removeHolidayYear(y.year) }, '删除') : null,
                    h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => openHoliday(y.year) }, y.external ? '更新' : '录入'))),
                  h('div', { className: 'dac-note', style: { marginTop: 6 } }, '点击年份切换要查看的年度。'))
                : h('div', { className: 'dac-empty', style: { marginTop: 8 } }, '还没有节假日年度数据'),
              holidayShownEntry
                ? (function showHolidayYear() {
                    const days = Array.isArray(holidayShownEntry.days) ? holidayShownEntry.days : []
                    const year = holidayShownEntry.year
                    const extraCount = holidaySavedExtras.filter((d) => typeof d === 'string' && d.startsWith(year + '-')).length
                    if (holView === 'holidays') {
                      const groups = holidayOnlyGroups(year, days, holidaySavedExtras)
                      return h('div', { className: 'dac-holonly', 'data-view': 'holidays', style: { marginTop: 8 } },
                        h('div', { className: 'dac-note', style: { marginBottom: 6 } }, year + ' 年共放假 ' + (days.length + extraCount) + ' 天' + (extraCount ? '（含额外闲时 ' + extraCount + ' 天）' : '')),
                        groups.length === 0 ? h('div', { className: 'dac-empty' }, '这一年还没有节假日数据') : null,
                        groups.map((g) => h('div', { key: g.month, className: 'dac-holgroup' },
                          h('div', { className: 'dac-holmonth' }, g.label),
                          h('div', { className: 'dac-holitems' }, g.items.map((it) => h('span', { key: it.key, className: 'dac-holpill', 'data-kind': it.kind, title: it.tip }, it.text)))))
                      )
                    }
                    const nowD = new Date()
                    const todayKey = localDateKey(nowD)
                    const todayYear = nowD.getFullYear()
                    const todayHasData = holidayYears.some((y) => y.year === todayYear)
                    const todayLabel = (nowD.getMonth() + 1) + ' 月 ' + nowD.getDate() + ' 日'
                    const allMonths = holidayCalendarMonths(year, days, holidaySavedExtras)
                    const clampedStart = Math.min(10, Math.max(1, holMonthStart))
                    const visibleMonths = allMonths.slice(clampedStart - 1, clampedStart + 2)
                    const yearAt = holidayYearOrder.indexOf(year)
                    const canPrev = clampedStart > 1 || yearAt > 0
                    const canNext = clampedStart < 10 || (yearAt >= 0 && yearAt < holidayYearOrder.length - 1)
                    const renderMonths = (list) => h('div', { className: 'dac-holcal' }, list.map((mo) => h('div', { key: mo.month, className: 'dac-month' },
                      h('div', { className: 'dac-monthtitle' }, mo.label),
                      h('div', { className: 'dac-monthgrid' },
                        HOL_WEEKDAYS.map((w, wi) => h('div', { key: 'w' + wi, className: 'dac-wd' + (wi >= 5 ? ' dac-wdend' : '') }, w)),
                        mo.cells.map((c, ci) => c
                          ? h('div', {
                              key: c.key + ':' + ci, className: 'dac-day' + (c.kind === 'workday' ? '' : ' dac-dayoff'),
                              'data-kind': c.kind, 'data-today': c.key === todayKey ? '1' : '0', title: c.tip,
                            }, c.day)
                          : h('div', { key: 'e' + ci, className: 'dac-day dac-dayempty' }))))))
                    const legend = h('div', { className: 'dac-holleg' },
                        h('span', null, h('i', { className: 'dac-holdot', 'data-kind': 'holiday' }), '法定放假日（闲时）'),
                        h('span', null, h('i', { className: 'dac-holdot', 'data-kind': 'extra' }), '额外闲时'),
                        h('span', null, h('i', { className: 'dac-holdot', 'data-kind': 'weekend' }), '周末（闲时）'),
                        h('span', null, h('i', { className: 'dac-holtodaydot' }), '今天'))
                    return h(React.Fragment, null,
                      h('div', { className: 'dac-holcalwrap', 'data-view': 'calendar', 'data-month-start': String(clampedStart), 'data-quarter': String(Math.floor((clampedStart - 1) / 3) + 1), 'data-today': todayKey, style: { marginTop: 8 } },
                        legend,
                        h('div', { className: 'dac-holnav' },
                          h('button', { className: 'dac-btn dac-btnmini', type: 'button', 'data-holnav': 'prev', disabled: !canPrev, title: '向前翻一个季度', onClick: () => moveHolidayQuarters(-1) }, '‹ 上一季度'),
                          h('div', { className: 'dac-holrange', 'data-holrange': '1' }, year + ' 年 · ' + clampedStart + '–' + (clampedStart + 2) + ' 月'),
                          h('span', { className: 'dac-sub', 'data-today-label': todayKey, title: '按当前实际日期显示今天是几号' }, '今天 ' + todayLabel),
                          h('button', { className: 'dac-btn dac-btnmini', type: 'button', 'data-holnav': 'next', disabled: !canNext, title: '向后翻一个季度', onClick: () => moveHolidayQuarters(1) }, '下一季度 ›'),
                          h('div', { className: 'dac-spacer' }),
                          h('button', {
                            className: 'dac-btn', type: 'button', 'data-holtoday': '1',
                            disabled: !todayHasData || (year === todayYear && clampedStart === holidayDefaultStart() && !holManual),
                            title: todayHasData ? '回到今天所在的季度' : '今天所在的年份暂无节假日数据',
                            onClick: backToHolidayToday,
                          }, '今天'),
                          h('button', { className: 'dac-btn', type: 'button', 'data-holall': 'open', onClick: () => setHolAll(true) }, '查看全年')),
                        renderMonths(visibleMonths),
                        h('div', { className: 'dac-sub' }, '每次显示一个季度（连续三个月），点「上一季度 / 下一季度」整季翻页；「查看全年」在弹窗里展示 ' + year + ' 年全部 12 个月。')),
                      holAll ? h(Modal, {
                        title: year + ' 年全年节假日日历',
                        onClose: () => setHolAll(false),
                        wide: true,
                        footer: [
                          h('div', { key: 'n', className: 'dac-sub' }, year + ' 年 · 全年 12 个月'),
                          h('div', { key: 'sp', className: 'dac-spacer' }),
                          h('button', { key: 'c', className: 'dac-btn', type: 'button', onClick: () => setHolAll(false) }, '关闭'),
                        ],
                      }, h('div', { 'data-holall-body': '1' },
                        legend,
                        h('div', { style: { height: 8 } }),
                        renderMonths(allMonths))) : null)
                  })()
                : null,
              accs && accs.holidays && !accs.holidays.currentCovered
                ? h('div', { className: 'dac-note', style: { color: '#e8a33d', marginTop: 6 } }, '\u26a0 当前年份没有节假日数据，可能把法定节假日误算成忙时。')
                : null),
            h('div', { className: 'dac-field', style: { marginTop: 12 } },
              h('label', { className: 'dac-label' }, '额外按「全天闲时」处理的日期（可选，一行一个 YYYY-MM-DD）'),
              h('textarea', {
                className: 'dac-input',
                rows: 3,
                value: exText,
                spellCheck: false,
                placeholder: '2027-03-03\n2027-06-07',
                style: { resize: 'vertical', fontFamily: 'ui-monospace, Consolas, monospace' },
                onChange: (e) => setExText(e.target.value),
              })),
            h('div', { className: 'dac-row', style: { marginTop: 8 } },
              h('button', {
                className: 'dac-btn',
                disabled: busy,
                onClick: () => run({ action: 'prefs', schedule: { extraHolidays: exText.split(/[\s,;]+/).filter(Boolean) } }, '节假日设置已保存'),
              }, '保存假日设置')),
            h('div', { className: 'dac-note', style: { marginTop: 8, opacity: 0.7 } },
              '峰/谷统计本身用的是账单里阿里云标注的 token 类型（_peak / _offpeak），不依赖本页设置；这里只影响「当前忙时/闲时、还有多久切换」的提示。')),

          /* 弹窗：导入某年节假日（粘贴通知原文 → 解析预览 → 保存） */
          hOn
            ? h(Modal, { title: String(hYear || '').trim() ? ('导入 ' + String(hYear).trim() + ' 年节假日') : '导入节假日', onClose: () => setHOn(false),
                footer: [
                  h('div', { key: 'n', className: 'dac-sub' }, hPrev ? ('已识别 ' + hPrev.count + ' 天' + (hPrev.year ? ' · ' + hPrev.year + ' 年' : '')) : '先粘贴通知再点「解析」'),
                  h('div', { key: 'sp', className: 'dac-spacer' }),
                  h('button', { key: 'p', className: 'dac-btn', type: 'button', disabled: hParseBusy || hSaveBusy || !hText.trim(), onClick: parseHoliday }, hParseBusy ? '解析中…' : '解析'),
                  h('button', { key: 's', className: 'dac-btn', type: 'button', disabled: hParseBusy || hSaveBusy || !hText.trim(), onClick: saveHoliday }, hSaveBusy ? '保存中…' : '保存'),
                ] },
              h('div', null,
                msg ? h('div', { className: 'dac-note ' + (msg.ok ? 'dac-ok' : 'dac-bad'), style: { marginBottom: '8px' } }, msg.text) : null,
                h('div', { className: 'dac-field' },
                  h('label', { className: 'dac-label' }, '年份（可留空，默认从通知标题自动识别）'),
                  h('input', { className: 'dac-input', value: hYear, inputMode: 'numeric', spellCheck: false, onChange: (e) => { setHYear(e.target.value); setHPrev(null); setMsg((m) => (m && !m.ok ? null : m)) }, placeholder: '留空自动识别，例如 2026' }),
                  h('div', { className: 'dac-note', style: { marginTop: 4, opacity: 0.75 } }, '直接粘贴通知原文即可：会识别「关于××××年部分节假日安排的通知」里的年份；若你填的年份与标题不一致，以通知标题为准并在这里回填。')),
                h('div', { className: 'dac-field' },
                  h('label', { className: 'dac-label' }, '通知原文（直接粘贴「×月×日放假」相关段落即可）'),
                  h('textarea', {
                    className: 'dac-input',
                    rows: 8,
                    value: hText,
                    spellCheck: false,
                    placeholder: '例如：元旦：1月1日放假1天；春节：1月28日至2月4日放假调休，共8天……',
                    style: { resize: 'vertical', fontFamily: 'ui-monospace, Consolas, monospace' },
                    onChange: (e) => { setHText(e.target.value); setHPrev(null); setMsg((m) => (m && !m.ok ? null : m)) },
                  })),
                hPrev
                  ? h('div', { className: 'dac-field' },
                      h('label', { className: 'dac-label' }, '识别结果（' + hPrev.count + ' 天）'),
                      hPrev.year
                        ? h('div', { className: 'dac-note', style: { marginTop: 4, color: hPrev.yearCorrected ? '#e8a33d' : undefined } },
                            '采用年份：' + hPrev.year + ' 年'
                            + (hPrev.yearSource === 'text'
                              ? (hPrev.yearCorrected
                                ? '（通知标题写的是 ' + hPrev.detectedYear + ' 年，原填写 ' + hPrev.requestedYear + ' 年，已自动更正）'
                                : '（从通知自动识别）')
                              : '（按你填写的年份）'))
                        : null,
                      h('div', { className: 'dac-note', style: { marginTop: 4, lineHeight: 1.7, wordBreak: 'break-all' } }, hPrev.days.join('、')),
                      (hPrev.warnings || []).length ? h('div', { className: 'dac-note', style: { color: '#e8a33d', marginTop: 4 } }, '\u26a0 ' + hPrev.warnings.join('；')) : null)
                  : null,
                h('div', { className: 'dac-note', style: { marginTop: 6, opacity: 0.75 } }, '只记录「放假日」；调休补班日不用录入——按计费规则，周末（含补班日）本来就全天按闲时。')))
            : null,

          /* 弹窗：全部阿里云账号 / RAM 用户（按阿里云账号筛选，账号内按用户名排序） */
          modal === 'accounts'
            ? h(Modal, { title: '全部阿里云账号 / RAM 用户', onClose: closeModal,
                footer: [
                  h('div', { key: 'count', className: 'dac-sub' }, '共 ' + allGroups.length + ' 个阿里云账号 · ' + accs.list.length + ' 个 RAM 用户'),
                  h('div', { key: 'sp', className: 'dac-spacer' }),
                  h('button', { key: 'add', className: 'dac-btn', type: 'button', disabled: busy || atLimit, onClick: openAdd, title: atLimit ? '已达到最多 ' + accs.maxAccounts + ' 个账号' : '通过弹窗添加只读 RAM 用户凭据' }, '添加 RAM 用户'),
                ] },
              (function showAccounts() {
                const shown = accFilter === 'all' ? allGroups : allGroups.filter((g) => g.key === accFilter)
                const filterOptions = [['all', '全部阿里云账号（' + allGroups.length + '）']].concat(allGroups.map((g) => [g.key, accountTitle(g)]))
                return h('div', null,
                  h('div', { className: 'dac-row', style: { gap: 10, marginBottom: 12, flexWrap: 'wrap' } },
                    h('span', { className: 'dac-label', style: { margin: 0 } }, '按阿里云账号筛选'),
                    h(Select, { value: accFilter, options: filterOptions, onChange: setAccFilter, title: '按阿里云账号筛选 RAM 用户' }),
                    h('div', { className: 'dac-spacer' }),
                    h('span', { className: 'dac-sub' }, '同一账号内按 RAM 用户名排序')),
                  shown.length === 0
                    ? h('div', { className: 'dac-empty' }, '没有匹配的账号')
                    : shown.map((g) => h('div', { key: g.key, className: 'dac-acctgroup' },
                        h('div', { className: 'dac-acctgrouphead' },
                          h('span', null, accountTitle(g)),
                          h('span', { className: 'dac-sub', style: { fontWeight: 400 } }, '· ' + g.items.length + ' 个 RAM 用户')),
                        g.items.map((a) => accountCard(a)))))
              })())
            : null,

          /* 弹窗：添加 / 编辑 RAM 用户（先校验再保存；密钥输入框只在弹窗里出现） */
          modal === 'add' || modal === 'edit'
            ? h(Modal, { title: editing ? '编辑 RAM 用户' : '添加 RAM 用户', small: true, onClose: closeModal,
                footer: [
                  h('button', { key: 'reload', className: 'dac-btn', type: 'button', onClick: () => { load(true); loadAccounts(true) } }, '重新查询'),
                  h('div', { key: 'sp', className: 'dac-spacer' }),
                  h('button', { key: 'cancel', className: 'dac-btn', type: 'button', onClick: closeModal }, '取消'),
                  h('button', { key: 'submit', className: 'dac-btn', type: 'button', disabled: !canSubmit, onClick: submit }, busy ? '校验中…' : (editing ? '保存' : '校验并添加')),
                ] },
              h('div', null,
                h('div', { className: 'dac-field' },
                  h('label', { className: 'dac-label' }, 'RAM 用户名（可选，留空自动识别）'),
                  h('input', { className: 'dac-input', value: form.label, onChange: (e) => setForm({ ...form, label: e.target.value }), placeholder: '例如：ram-readonly / billing-viewer', spellCheck: false })),
                h('div', { className: 'dac-field' },
                  h('label', { className: 'dac-label' }, 'AccessKey ID'),
                  h('input', { className: 'dac-input', value: form.ak, onChange: (e) => setForm({ ...form, ak: e.target.value }), placeholder: editing ? '留空表示不修改' : 'LTAI...', spellCheck: false, autoComplete: 'off' })),
                h('div', { className: 'dac-field' },
                  h('label', { className: 'dac-label' }, 'AccessKey Secret'),
                  h('input', { className: 'dac-input', type: 'password', value: form.sk, onChange: (e) => setForm({ ...form, sk: e.target.value }), placeholder: editing ? '留空表示不修改' : '请输入 Secret', autoComplete: 'new-password' })),
                h('div', { className: 'dac-note' }, editing
                  ? 'AccessKey 留空表示不修改；保存前会校验新凭据，通过后才写入。'
                  : '点击「校验并添加」会先调用阿里云接口校验 AK/SK 并识别所属阿里云账号，校验不通过不会保存。密钥保存在 DSH 凭据服务里，界面不显示。'),
                msg ? h('div', { className: 'dac-note ' + (msg.ok ? 'dac-ok' : 'dac-bad') }, msg.text) : null))
            : null)
    }

    /* ---------------------------------------------------------------- 流水页 */

    const ACCOUNTS = [
      { key: 'all', label: '全部', pick: (it) => num(it.gross) },
        { key: 'coupon', label: '代金券抵扣', pick: (it) => num(it.coupon) },
      { key: 'cash', label: '现金', pick: (it) => cashOf(it) },
      { key: 'prepaid', label: '储值卡', pick: (it) => num(it.prepaid) },
      { key: 'pkg', label: '资源包', pick: (it) => num(it.pkg) },
    ]

    function niceCeil(v) {
      if (!(v > 0)) return 1
      const exp = Math.pow(10, Math.floor(Math.log10(v)))
      const f = v / exp
      const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10
      return nice * exp
    }

    /** accountKey：结算方式；modelKey：模型（InstanceID 第三段）；metric：money | usage。 */
    function aggregateFlows(payload, accountKey, metric, modelKey) {
      const items = (payload && payload.items) || []
      const days = (payload && payload.days) || []
      const acc = ACCOUNTS.find((a) => a.key === accountKey) || ACCOUNTS[0]
      const usageMode = metric === 'usage'
      /* 峰/谷分段只服务于柱状图悬停：永远给 token 用量 + 原价金额，不随「口径」或「结算方式」变化。 */
      const tokenPeriod = (it) => {
        const tt = String(it.tokenType || '')
        return /offpeak$/i.test(tt) ? 'offpeak' : /peak$/i.test(tt) ? 'peak' : null
      }
      const segBucket = () => ({ usage: 0, gross: 0, coupon: 0, units: new Map() })

      const classify = (it) => {
        const share = acc.pick(it)
        /* 免费用量不产生账单行，这里只用来避免把"有用量却 0 元"的行算进真实扣款账户。 */
        const isFree = !!it.free
        let counts
        if (usageMode) counts = accountKey === 'all' ? true : !isFree && share > 0
        else counts = true
        return { it, share, counts }
      }

      /* 先用"账号 + 模型"筛过的集合，再定主导单位（千tokens / GB / 次…）。 */
      const pool = items.filter((it) => !modelKey || modelKey === 'all' || it.model === modelKey)
      const unitTotals = new Map()
      for (const it of pool) {
        const cls = classify(it)
        /* 主导单位在金额口径下也要算：导出汇总的「用量」列只取主导单位，不混加千tokens与次。 */
        if (cls.counts) {
          const u = it.usageUnit || '次'
          unitTotals.set(u, (unitTotals.get(u) || 0) + num(it.usage))
        }
      }
      let unitLabel = ''
      let unitBest = -1
      for (const [k, v] of unitTotals) { if (v > unitBest) { unitBest = v; unitLabel = k } }
      unitLabel = unitLabel || '次'

      const rows = new Map()
      for (const d of days) rows.set(d, { date: d, value: 0, gross: 0, coupon: 0, cash: 0, prepaid: 0, pkg: 0, usage: 0, mainUsage: 0, products: new Map(), seg: { peak: segBucket(), offpeak: segBucket() } })
      const modelTotals = new Map()
      for (const it of pool) {
        const cls = classify(it)
        const value = usageMode ? num(it.usage) : cls.share
        const u = it.usageUnit || '次'
        const mname = it.model || it.product || '其它'
        const mcur = modelTotals.get(mname) || { model: mname, value: 0, usage: 0, gross: 0, coupon: 0 }
        /* 用量口径的模型排行同样只累计主导单位；其它单位的模型保留条目（可单独选中查看），但数值为 0。 */
        if (cls.counts && (!usageMode || u === unitLabel)) {
          mcur.value += value
          mcur.usage += num(it.usage)
          mcur.gross += num(it.gross)
          mcur.coupon += num(it.coupon)
        }
        modelTotals.set(mname, mcur)
        const row = rows.get(it.date)
        if (!row) continue
        /* 悬停用的峰/谷数据：pool 已按账号(RAM)+模型筛过，这里再忽略口径(金额/用量)与结算方式。 */
        const pk = tokenPeriod(it)
        if (pk) {
          const sg = row.seg[pk]
          const u = it.usageUnit || '千tokens'
          sg.usage += num(it.usage)
          sg.gross += num(it.gross)
          sg.coupon += num(it.coupon)
          sg.units.set(u, (sg.units.get(u) || 0) + num(it.usage))
        }
        if (!cls.counts) continue
        /* 用量模式只累计主导单位，不同量纲不可相加。 */
        if (usageMode && u !== unitLabel) continue
        row.gross += num(it.gross)
        row.coupon += num(it.coupon)
        row.cash += cashOf(it)
        row.prepaid += num(it.prepaid)
        row.pkg += num(it.pkg)
        row.usage += num(it.usage)
        /* 导出用的「用量」列永远只取主导单位，金额口径下也不把千tokens和次混在一列。 */
        if (u === unitLabel) row.mainUsage += num(it.usage)
        row.value += value
        const pname = it.product || '其它'
        row.products.set(pname, (row.products.get(pname) || 0) + value)
      }
      for (const r of rows.values()) {
        for (const k of ['peak', 'offpeak']) {
          let best = -1
          let label = ''
          for (const [u, v] of r.seg[k].units) if (v > best) { best = v; label = u }
          r.seg[k].unitLabel = label || '千tokens'
        }
      }
      const list = days.map((d) => rows.get(d))
      const total = list.reduce((s, r) => s + r.value, 0)
      const productTotals = new Map()
      for (const r of list) for (const [k, v] of r.products) productTotals.set(k, (productTotals.get(k) || 0) + v)
      const products = Array.from(productTotals.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6)
      const models = Array.from(modelTotals.values()).sort((a, b) => b.value - a.value)
      return { list, total, unitLabel, products, models }
    }
    function BarChart({ points, money, unitLabel }) {
      const [hover, setHover] = React.useState(-1)
      const W = 760
      const H = 210
      const padL = 54
      const padR = 12
      const padT = 14
      const padB = 30
      const innerW = W - padL - padR
      const innerH = H - padT - padB
      const max = niceCeil(points.reduce((m, p) => Math.max(m, p.value), 0))
      const bw = innerW / Math.max(1, points.length)
      const barW = Math.max(4, Math.min(30, bw * 0.62))
      const ticks = [0, 0.25, 0.5, 0.75, 1]
      const labelEvery = points.length > 16 ? Math.ceil(points.length / 8) : 1
      const tickText = (v) => (money ? '¥' + (v >= 10 ? v.toFixed(0) : v.toFixed(2)) : (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(Math.round(v))))
      const hoverPt = hover >= 0 && points[hover] ? points[hover] : null
      /* 悬停弹窗永远同时给峰/谷的 token 用量与金额（不受口径影响）；靠边时改变对齐方向避免溢出。 */
      const tipPct = hoverPt ? ((padL + bw * (hover + 0.5)) / W) * 100 : 0
      const tipTransform = tipPct > 72 ? 'translate(-100%,-100%)' : tipPct < 26 ? 'translate(0,-100%)' : 'translate(-50%,-100%)'
      const seg = hoverPt && hoverPt.seg ? hoverPt.seg : null
      const hasSeg = !!(seg && (num(seg.peak.usage) > 0 || num(seg.peak.gross) > 0 || num(seg.offpeak.usage) > 0 || num(seg.offpeak.gross) > 0))
      const segLine = (label, b) => h('div', { style: { display: 'flex', gap: 14, justifyContent: 'space-between' } },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary,#9aa4b2)' } }, label),
        h('span', null,
          (Math.round(num(b.usage) * 10) / 10).toLocaleString('zh-CN') + ' ' + b.unitLabel + ' · ' + fmt(num(b.gross)) +
          (num(b.coupon) > 0 ? '（券 ' + fmt(num(b.coupon)) + '）' : '')))

      return h('div', { className: 'dac-chart' },
        h('svg', { viewBox: '0 0 ' + W + ' ' + H, style: { width: '100%', height: 'auto', display: 'block' }, role: 'img' },
          ticks.map((t) =>
            h('g', { key: 't' + t },
              h('line', {
                x1: padL, x2: W - padR,
                y1: padT + innerH * (1 - t), y2: padT + innerH * (1 - t),
                stroke: 'var(--dsw-alias-separator-primary, rgba(127,127,127,.18))',
                strokeDasharray: t === 0 ? '' : '3 3',
                strokeWidth: 1,
              }),
              h('text', {
                x: padL - 8, y: padT + innerH * (1 - t) + 3.5,
                textAnchor: 'end', fontSize: 9.5,
                fill: 'var(--dsw-alias-label-secondary, #9aa4b2)',
              }, tickText(max * t)))),
          points.map((p, i) => {
            const hgt = max > 0 ? (p.value / max) * innerH : 0
            const x = padL + bw * i + (bw - barW) / 2
            const y = padT + innerH - hgt
            const on = hover === i
            return h('g', { key: p.date },
              h('rect', {
                x, y: hgt > 0.4 ? y : padT + innerH - 0.8, width: barW, height: Math.max(hgt, 0.8),
                rx: 2, fill: on ? 'var(--dsw-alias-brand-primary, #4c8dff)' : 'rgba(76,141,255,.55)',
              }),
              i % labelEvery === 0 || on
                ? h('text', {
                    x: padL + bw * i + bw / 2, y: H - 10,
                    textAnchor: 'middle', fontSize: 9.5,
                    fill: on ? 'var(--dsw-alias-label-primary, #e8ecf4)' : 'var(--dsw-alias-label-secondary, #9aa4b2)',
                  }, p.date.slice(5))
                : null,
              h('rect', {
                x: padL + bw * i, y: padT, width: bw, height: innerH, fill: 'transparent',
                onMouseEnter: () => setHover(i), onMouseLeave: () => setHover((cur) => (cur === i ? -1 : cur)),
              }))
          })),
        hoverPt
          ? h('div', {
              className: 'dac-tip',
              style: {
                left: tipPct + '%',
                top: ((padT + innerH * (1 - (max > 0 ? hoverPt.value / max : 0))) / H) * 100 + '%',
                transform: tipTransform,
              },
            },
            h('div', { style: { fontWeight: 600 } }, hoverPt.date),
            h('div', null, (money ? fmt(hoverPt.value) : (Math.round(hoverPt.value * 10) / 10).toLocaleString('zh-CN') + ' ' + unitLabel)),
            money && hoverPt.coupon ? h('div', { style: { color: 'var(--dsw-alias-label-secondary,#9aa4b2)' } }, '其中代金券 ' + fmt(hoverPt.coupon)) : null,
            hasSeg
              ? [
                  h('div', { key: 'sep', className: 'dac-tipsep' }),
                  h('div', { key: 'peak' }, segLine('峰段 · 忙时原价', seg.peak)),
                  h('div', { key: 'offpeak' }, segLine('谷段 · 闲时 5 折', seg.offpeak)),
                ]
              : null)
          : null)
    }

    let selectUid = 0
    /**
     * 自绘下拉（原生 select 的弹层会带黑边，这里完全自己画）。
     * 键盘可操作：焦点留在触发按钮上，上下键移动高亮，Enter/空格选中，Esc 关闭；
     * 选项 tabIndex=-1 且鼠标按下不抢焦点，避免弹层在键盘/鼠标切换时被 blur 提前关掉。
     */
    function Select({ value, options, onChange, title }) {
      const [open, setOpen] = React.useState(false)
      const [active, setActive] = React.useState(-1)
      const idRef = React.useRef(null)
      if (!idRef.current) idRef.current = 'dac-sel-' + (++selectUid)
      const listId = idRef.current + '-list'
      const curIndex = options.findIndex((o) => o[0] === value)
      const cur = curIndex >= 0 ? options[curIndex] : null
      const openAt = (idx) => {
        setActive(options.length ? Math.max(0, Math.min(options.length - 1, idx)) : -1)
        setOpen(true)
      }
      const choose = (k) => { setOpen(false); onChange(k) }
      const onKeyDown = (e) => {
        const key = e && e.key
        if (!key) return
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          e.preventDefault && e.preventDefault()
          if (!options.length) return
          if (!open) { openAt(curIndex >= 0 ? curIndex : (key === 'ArrowDown' ? 0 : options.length - 1)); return }
          const step = key === 'ArrowDown' ? 1 : -1
          const start = active >= 0 && active < options.length ? active : (curIndex >= 0 ? curIndex : (step > 0 ? -1 : 0))
          setActive((start + step + options.length) % options.length)
          return
        }
        if (key === 'Home' || key === 'End') {
          if (!open || !options.length) return
          e.preventDefault && e.preventDefault()
          setActive(key === 'Home' ? 0 : options.length - 1)
          return
        }
        if (key === 'Enter' || key === ' ') {
          e.preventDefault && e.preventDefault()
          if (!open) { openAt(curIndex >= 0 ? curIndex : 0); return }
          if (active >= 0 && options[active]) choose(options[active][0])
          return
        }
        if (key === 'Escape') {
          if (!open) return
          e.preventDefault && e.preventDefault()
          setOpen(false)
          return
        }
        if (key === 'Tab' && open) setOpen(false)
      }
      return h('div', { className: 'dac-selwrap' },
        h('button', {
          type: 'button',
          className: 'dac-selbtn',
          'data-open': open ? '1' : '0',
          title: title || (cur && cur[1]) || '',
          role: 'combobox',
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': open ? listId : undefined,
          'aria-activedescendant': open && active >= 0 ? listId + '-opt-' + active : undefined,
          onClick: () => {
            if (open) { setOpen(false); return }
            openAt(curIndex >= 0 ? curIndex : 0)
          },
          onKeyDown,
          onBlur: () => setTimeout(() => setOpen(false), 140),
        },
          h('span', { className: 'dac-selcur' }, (cur && cur[1]) || ''),
          h('span', { className: 'dac-selarrow' }, '\u25BE')),
        open
          ? h('div', { className: 'dac-selpop', id: listId, role: 'listbox' }, options.map(([k, label], i) => h('button', {
              key: k,
              id: listId + '-opt-' + i,
              type: 'button',
              role: 'option',
              tabIndex: -1,
              'aria-selected': k === value ? 'true' : 'false',
              className: 'dac-selopt',
              'data-on': k === value ? '1' : '0',
              'data-active': i === active ? '1' : '0',
              title: label,
              onMouseEnter: () => setActive(i),
              onMouseDown: (ev) => { ev.preventDefault(); choose(k) },
            },
              h('span', { className: 'dac-selcur' }, label),
              k === value ? h('span', { className: 'dac-check' }, '\u2713') : null)))
          : null)
    }

    function FlowsView({ onGoSettings }) {
      const st = useStore()
      const accs = useAccounts()
      const errors = (st.payload && st.payload.errors) || []
      const noCreds = errors.some((e) => e && (e.code === 'NoCredentials' || e.code === 'NoAccounts'))
      const [days, setDays] = React.useState(7)
      const [from, setFrom] = React.useState('')
      const [to, setTo] = React.useState('')
      const [account, setAccountKey] = React.useState('all')
      const [metric, setMetric] = React.useState('money')
      const [modelKey, setModelKey] = React.useState('all')
      const [data, setData] = React.useState(null)
      const [dataKey, setDataKey] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const seq = React.useRef(0)
      /* 导出格式：xlsx（默认，带千分位与冻结表头）/ csv */
      const [efmt, setEfmt] = React.useState(ui.exportFmt || 'xlsx')
      const pickFmt = (v) => { ui.exportFmt = v; setEfmt(v) }

      /* 当前筛选对应的请求标识；响应回来时连同数据一起记下，切筛选后旧数据因 key 不匹配而不再渲染。 */
      const queryKeyFor = (n) => (n === -1 ? 'range:' + from + ':' + to : 'days:' + n) + '|' + (ui.accountId || '')

      const loadFlows = (n, force) => {
        const mine = seq.current + 1
        seq.current = mine
        const key = queryKeyFor(n)
        setLoading(true)
        setError(null)
        const qs = []
        if (n === -1) qs.push('from=' + encodeURIComponent(from), 'to=' + encodeURIComponent(to))
        else qs.push('days=' + n)
        if (force) qs.push('refresh=1')
        if (ui.accountId) qs.push('account=' + encodeURIComponent(ui.accountId))
        fetch(FLOWS_URL + '?' + qs.join('&'), { cache: 'no-store' })
          .then((r) => r.json())
          .then((out) => {
            if (mine !== seq.current) return
            setData(out)
            setDataKey(key)
            if (out && out.errors && out.errors.length && !(out.items && out.items.length)) setError(out.errors[0].message || '读取失败')
          })
          .catch((err) => { if (mine === seq.current) setError(String((err && err.message) || err)) })
          .then(() => { if (mine === seq.current) setLoading(false) })
      }

      React.useEffect(() => {
        if (days === -1 && !(from && to)) {
          /* 自定义区间还没填全：不请求，并作废在途请求，避免旧响应落到新筛选上。 */
          seq.current += 1
          setLoading(false)
          setError(null)
          return
        }
        loadFlows(days, false)
      }, [days, from, to, ui.accountId])

      if (noCreds) {
        return h('div', { className: 'dac-card' },
          h('div', { className: 'dac-h' }, '还没有配置 AK/SK'),
          h('div', { style: { fontSize: 13, marginBottom: 12 } }, '配置只读 AccessKey 后才能按天查看用量与流水。'),
          h('button', { className: 'dac-btn', onClick: onGoSettings }, '去设置里填写'))
      }

      const money = metric === 'money'
      const viewData = data && dataKey === queryKeyFor(days) ? data : null
      const aggAll = aggregateFlows(viewData, account, metric, 'all')
      const knownModels = aggAll.models.map((m) => m.model)
      const pickedModel = modelKey !== 'all' && knownModels.indexOf(modelKey) < 0 ? 'all' : modelKey
      const agg = pickedModel === 'all' ? aggAll : aggregateFlows(viewData, account, metric, pickedModel)
      const fmtVal = (v) => (money ? fmt(v) : (Math.round(v * 10) / 10).toLocaleString('zh-CN') + ' ' + agg.unitLabel)
      const accLabel = (ACCOUNTS.find((a) => a.key === account) || ACCOUNTS[0]).label
      const scopeLabel = accLabel + (pickedModel === 'all' ? '' : ' · ' + pickedModel)
      const rangeLabel = days === -1 ? (from || '?') + ' ~ ' + (to || '?') : '近 ' + days + ' 天'

      const modelOptions = [['all', '全部模型']].concat(knownModels.map((m) => [m, m]))

      const cell = (v) => {
        const s = String(v == null ? '' : v)
        return /[",\r\n\t]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
      }
      const rangeTag = days === -1 ? (from || '?') + '_' + (to || '?') : days + 'd'
      const safeTag = (s) => String(s || '').replace(/[\\/:*?"<>|\s]/g, '_')
      const saveBlob = (fileName, payload, mime) => {
        const blob = payload instanceof Uint8Array ? new Blob([payload], { type: mime }) : new Blob([payload], { type: mime })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = fileName
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(url), 3000)
      }
      const saveGrid = (baseName, sheets) => {
        if (efmt === 'xlsx') saveBlob(baseName + '.xlsx', buildXlsx(sheets), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        else saveBlob(baseName + '.csv', '\ufeff' + sheets[0].rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8')
      }

      /* 汇总导出：列名、金额列与数值都跟随当前口径；用量列只取主导单位，不把千tokens和次混加。 */
      const exportSummary = () => {
        const usageHead = '用量（' + agg.unitLabel + '）'
        const sumBy = (k) => agg.list.reduce((s, r) => s + num(r[k]), 0)
        const round2 = (v) => Number(num(v).toFixed(2))
        const roundUsage = (v) => Math.round(num(v) * 10) / 10
        let rows
        let moneyCols
        let widths
        if (money) {
          rows = [['日期', '金额（元）', usageHead, '原价', '代金券', '现金', '储值卡', '资源包']]
          for (const r of agg.list) {
            rows.push([r.date, round2(r.value), roundUsage(r.mainUsage), round2(r.gross), round2(r.coupon), round2(r.cash), round2(r.prepaid), round2(r.pkg)])
          }
          rows.push(['合计', round2(agg.total), '', round2(sumBy('gross')), round2(sumBy('coupon')), round2(sumBy('cash')), round2(sumBy('prepaid')), round2(sumBy('pkg'))])
          moneyCols = [1, 3, 4, 5, 6, 7]
          widths = [12, 14, 16, 14, 14, 14, 14, 14]
        } else {
          rows = [['日期', usageHead, '原价', '代金券', '现金', '储值卡', '资源包']]
          for (const r of agg.list) {
            rows.push([r.date, roundUsage(r.value), round2(r.gross), round2(r.coupon), round2(r.cash), round2(r.prepaid), round2(r.pkg)])
          }
          rows.push(['合计', roundUsage(agg.total), round2(sumBy('gross')), round2(sumBy('coupon')), round2(sumBy('cash')), round2(sumBy('prepaid')), round2(sumBy('pkg'))])
          moneyCols = [2, 3, 4, 5, 6]
          widths = [12, 16, 14, 14, 14, 14, 14]
        }
        saveGrid('aliyun-bill-summary-' + rangeTag + '-' + safeTag(account) + '-' + safeTag(pickedModel),
          [{ name: '按天汇总', rows, widths, moneyCols }])
      }

      /* 明细导出：逐条账单行（与阿里云控制台「账单明细」同一粒度：产品/计费项/实例/天）。 */
      const exportItems = () => {
        const pick = (ACCOUNTS.find((a) => a.key === account) || {}).pick
        const head = ['账单日期', '产品', '计费项', '实例ID', '规格/模型', 'Token类型', '地域', '原价', '代金券抵扣', '现金', '储值卡', '资源包', '应付金额', '用量', '用量单位', '账期']
        const list = ((viewData && viewData.items) || [])
          .filter((it) => pickedModel === 'all' || String(it.model) === pickedModel)
          .filter((it) => account === 'all' || !pick || pick(it) > 0)
          .slice()
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
        const rows = [head]
        for (const it of list) {
          rows.push([
            it.date, it.product || '', it.item || '', it.instance || '', it.spec || it.model || '', it.tokenType || '', it.region || '',
            Number(Number(it.gross).toFixed(4)), Number(Number(it.coupon).toFixed(4)), Number(cashOf(it).toFixed(4)),
            Number(Number(it.prepaid).toFixed(4)), Number(Number(it.pkg).toFixed(4)), Number(Number(it.payable).toFixed(4)),
            it.usage, it.usageUnit, it.cycle,
          ])
        }
        saveGrid('aliyun-bill-detail-' + rangeTag + '-' + safeTag(account) + '-' + safeTag(pickedModel),
          [{ name: '账单明细', rows, widths: [12, 18, 22, 26, 26, 18, 10, 13, 13, 12, 12, 12, 13, 12, 10, 9], moneyCols: [7, 8, 9, 10, 11, 12] }])
      }

      /* 券清单导出：券是账号级数据，直接从当前 overview 载荷取，不依赖流水接口。 */
      const exportCouponsHere = () => {
        /* overview 的数据在 payload.data 里（与明细页同一个 pickData），不是 payload 顶层。 */
        const d = pickData(st && st.payload) || {}
        const list = d.coupons || []
        if (!list.length) { setError('还没有代金券数据，先点「刷新」拉一次'); return }
        const sheet = couponSheet(list, d.couponExclude)
        if (efmt === 'xlsx') {
          downloadFile(couponFileName(), buildXlsx([sheet]),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        } else {
          downloadFile(couponFileName().replace(/\.xlsx$/, '.csv'),
            '\ufeff' + sheet.rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8')
        }
      }

      return h('div', null,
        h('div', { className: 'dac-filters' },
          AccountPickers({ accs }),
          h('div', { className: 'dac-fld' },
            h('span', { className: 'dac-fldlab' }, '结算方式'),
            h(Select, { value: account, options: ACCOUNTS.map((a) => [a.key, a.label]), onChange: setAccountKey })),
          h('div', { className: 'dac-fld' },
            h('span', { className: 'dac-fldlab' }, '模型'),
            h(Select, { value: pickedModel, options: modelOptions, onChange: setModelKey })),
          h('div', { className: 'dac-fld' },
            h('span', { className: 'dac-fldlab' }, '时间范围'),
            h(Select, { value: String(days), options: [['7', '近 7 天'], ['30', '近 30 天'], ['90', '近 90 天'], ['-1', '自定义区间']], onChange: (v) => setDays(Number(v)) })),
          days === -1
            ? h('div', { className: 'dac-fld' },
                h('span', { className: 'dac-fldlab' }, '起止'),
                h('input', { className: 'dac-date', type: 'date', value: from, max: to || undefined, onChange: (e) => setFrom(e.target.value) }),
                h('span', { className: 'dac-datesep' }, '~'),
                h('input', { className: 'dac-date', type: 'date', value: to, min: from || undefined, onChange: (e) => setTo(e.target.value) }))
            : null,
          h('div', { className: 'dac-fld' },
            h('span', { className: 'dac-fldlab' }, '口径'),
            h(Select, { value: metric, options: [['money', '金额'], ['usage', '用量']], onChange: setMetric })),
          ),
        h('div', { className: 'dac-filters dac-actions' },
          h('span', { className: 'dac-fldlab' }, '导出'),
          h('button', { className: 'dac-chip', 'data-on': efmt === 'csv' ? '1' : '0', onClick: () => pickFmt('csv'), title: '导出为 CSV' }, 'CSV'),
          h('button', { className: 'dac-chip', 'data-on': efmt === 'xlsx' ? '1' : '0', onClick: () => pickFmt('xlsx'), title: '导出为 Excel（千分位 + 冻结表头）' }, 'XLSX'),
          h('button', { className: 'dac-btn', disabled: !agg.list.length, onClick: exportSummary, title: '按天汇总（金额 + 用量）' }, '导出汇总'),
          h('button', { className: 'dac-btn', disabled: !(viewData && viewData.items && viewData.items.length), onClick: exportItems, title: '逐条账单行（产品/计费项/实例/天）' }, '导出明细'),
          h('button', { className: 'dac-btn', onClick: exportCouponsHere, title: '代金券清单：面值/余额/已用/到期时间' }, '导出券清单'),
          h('div', { className: 'dac-spacer' }),
          h('button', { className: 'dac-btn', disabled: loading, onClick: () => loadFlows(days, true) }, loading ? '读取中…' : '刷新')),
        h('div', { className: 'dac-card' },
          h('div', { className: 'dac-sub' }, scopeLabel + ' · ' + rangeLabel + '合计'),
          h('div', { className: 'dac-total' }, money ? fmt(agg.total) : Math.round(agg.total * 10) / 10 + ' ' + agg.unitLabel),
          agg.total === 0 && !loading
            ? h('div', { className: 'dac-note' }, '这个组合这段时间没有发生扣款 / 没有用量，换个账户或模型看看。')
            : null,
          loading && !viewData ? h('div', { className: 'dac-note' }, '正在按天拉取账单（首次约 1-2 秒）…') : null,
          !money && agg.list.length > 0
            ? h('div', { className: 'dac-note' }, '用量口径按主导单位「' + agg.unitLabel + '」统计，其它单位的行不计入；在「模型」里单独选中某个模型，可查看该模型自己的主导单位。')
            : null,
          error ? h('div', { className: 'dac-note dac-bad' }, error) : null,
          h('div', { className: 'dac-note' }, '免费额度不体现在账单里，可在 ',
            h('a', {
              href: 'https://bailian.console.aliyun.com/',
              target: '_blank',
              rel: 'noreferrer',
              style: { color: 'var(--dsw-alias-brand-primary,#4c8dff)' },
            }, '百炼控制台 → 模型服务 → 免费额度'),
            ' 查看。')),
        (function peakCard() {
          const sp = splitPeriods(viewData, account, metric, pickedModel)
          const rowsAll = sp.peak.rows + sp.offpeak.rows + sp.unknown.rows
          if (!rowsAll) return null
          const tot = sp.peak.value + sp.offpeak.value
          const pct = (b) => (tot > 0 ? Math.round((b.value / tot) * 100) : 0)
          const amount = (b) => fmt(b.gross) + (b.coupon > 0 ? '（券 ' + fmt(b.coupon) + '）' : '')
          const usage = (b) => (Math.round(b.usage * 10) / 10).toLocaleString('zh-CN') + ' ' + b.unitLabel
          const line = (label, b, tone) => h('div', { className: 'dac-kv' },
            h('span', null, label),
            h('span', { style: { textAlign: 'right' } },
              amount(b),
              h('span', { style: { opacity: 0.65, marginLeft: 6 } }, '· ' + usage(b)),
              h('span', { style: { opacity: 0.5, marginLeft: 6, color: tone || undefined } }, pct(b) + '%')))
          const sch = (viewData && viewData.schedule) || (accs && accs.schedule) || null
          return h('div', { className: 'dac-card' },
            h('div', { className: 'dac-h' }, '峰 / 谷分段'),
            line('忙时·原价（_peak）', sp.peak),
            line('闲时·5 折（_offpeak）', sp.offpeak),
            sp.unknown.rows > 0 ? line('未标注时段', sp.unknown) : null,
            h('div', { className: 'dac-note' }, '金额=原价，括号内是代金券抵扣；百分比按当前口径（' + (money ? '金额' : '用量') + '）占比。'),
            h('div', { className: 'dac-note' }, '时段判定用账单里阿里云标的 token 类型后缀，不是按本机钟点估算。'),
            periodText(sch) ? h('div', { className: 'dac-note' }, '\u23f1 ' + periodText(sch)) : null,
            sch && sch.summary ? h('div', { className: 'dac-note', style: { opacity: 0.7 } }, sch.summary) : null)
        })(),
        h('div', { className: 'dac-card' },
          h('div', { className: 'dac-h' }, '每日' + (money ? '金额（元）' : '用量（' + agg.unitLabel + '）')),
          (loading && !viewData) || agg.list.length === 0
            ? h('div', { className: 'dac-empty' }, loading ? '读取中…' : '这段时间没有账单数据')
            : h(BarChart, { points: agg.list, money, unitLabel: agg.unitLabel })),
        agg.products.length > 0
          ? h(Collapse, { id: 'flows-products', title: '按产品', sub: agg.products.length + ' 个产品', defaultOpen: false },
              agg.products.map(([name, v]) => kv(name, fmtVal(v))))
          : null,
        agg.models.length > 0
          ? h('div', { className: 'dac-card' },
              h('div', { className: 'dac-h' }, '按模型' + (money ? '金额排行' : '用量排行')),
              h('div', { className: 'dac-rank' },
                agg.models.slice(0, 12).map((m, i) => {
                  const pct = agg.total > 0 ? (m.value / agg.total) * 100 : 0
                  return h('div', { className: 'dac-rankrow', key: m.model, title: m.model + ' · ' + fmtVal(m.value) },
                    h('span', { className: 'dac-rankno' }, String(i + 1)),
                    h('span', { className: 'dac-rankname' }, m.model),
                    h('span', { className: 'dac-rankbar' }, h('i', { style: { width: Math.max(2, Math.min(100, pct)) + '%' } })),
                    h('span', { className: 'dac-rankval' }, fmtVal(m.value)),
                    h('span', { className: 'dac-rankpct' }, pct >= 10 ? Math.round(pct) + '%' : pct.toFixed(1) + '%'))
                })),
              agg.models.length > 12
                ? h('div', { className: 'dac-note' }, '仅显示前 12 个模型，其余 ' + (agg.models.length - 12) + ' 个合计 ' + fmtVal(agg.models.slice(12).reduce((s, m) => s + m.value, 0)))
                : null)
          : null,
        h(Collapse, { id: 'flows-daily', title: '每日明细', sub: agg.list.length + ' 天', defaultOpen: false },
          h('div', { className: 'dac-tblwrap' },
            h('table', { className: 'dac-tbl' },
            h('thead', null, h('tr', null,
              h('th', null, '日期'),
              h('th', null, money ? '金额' : '用量'),
              h('th', null, '原价'),
              h('th', null, '代金券'),
              h('th', null, '现金'))),
            h('tbody', null, agg.list.slice().reverse().map((r) => h('tr', { key: r.date },
              h('td', null, r.date),
              h('td', null, fmtVal(r.value)),
              h('td', null, fmt(r.gross)),
              h('td', null, fmt(r.coupon)),
              h('td', null, fmt(r.cash)))))))))
    }

    /* ---------------------------------------------------------------- 用量与成本（估算） */

    /** token 构成的固定顺序与配色：读图例与柱状图共用。 */
    const TOKEN_PARTS = [
      { key: 'inputTokens', label: '未缓存输入', color: '#4c8dff' },
      { key: 'cacheReadTokens', label: '缓存读取', color: '#22a06b' },
      { key: 'cacheWriteTokens', label: '缓存写入', color: '#d9822b' },
      { key: 'outputTokens', label: '输出', color: '#8b7cf6' },
    ]
    const PRICE_FIELDS = [
      { field: 'input', label: '输入', hint: '元 / 百万 tokens' },
      { field: 'cacheRead', label: '缓存读', hint: '元 / 百万 tokens' },
      { field: 'cacheWrite', label: '缓存写', hint: '元 / 百万 tokens' },
      { field: 'output', label: '输出', hint: '元 / 百万 tokens' },
      { field: 'offpeak', label: '闲时折扣', hint: '乘数，0.5 = 5 折' },
    ]
    const MAX_PRICE_ROWS = 50

    /** 每日 token 堆叠柱：只展示数量；悬停单日柱显示精确 tokens 与估算花费。 */
    function TokenTrend({ daily }) {
      const rows = Array.isArray(daily) ? daily : []
      const max = rows.reduce((m, r) => Math.max(m, num(r && r.totalTokens)), 0)
      if (!rows.length || max <= 0) return h('div', { className: 'dac-empty' }, '暂无 token 用量')
      return h('div', null,
        h('div', { className: 'dac-trend', role: 'img', 'aria-label': '每日 token 堆叠趋势' },
          rows.map((d) => {
            const total = num(d && d.totalTokens)
            const hpx = Math.max(total > 0 ? 3 : 0, Math.round((total / max) * 140))
            return h('div', {
              key: d.date,
              className: 'dac-trendcol',
              title: d.date + '：' + fmtInt(total) + ' tokens，估算 ' + fmtCost(d.estimatedCost),
            },
            h('div', { className: 'dac-trendstack', style: { height: hpx + 'px' } },
              TOKEN_PARTS.map((p) => {
                const v = num(d[p.key])
                if (v <= 0) return null
                return h('i', { key: p.key, style: { height: (v / total * 100) + '%', background: p.color } })
              })))
          })),
        h('div', { className: 'dac-trendaxis' },
          h('span', null, rows[0].date),
          h('span', null, rows[rows.length - 1].date)),
        h('div', { className: 'dac-trendlegend' },
          TOKEN_PARTS.map((p) => h('span', { key: p.key }, h('i', { className: 'dac-dot', style: { background: p.color } }), p.label))))
    }

    const HEAT_RANGES = [[12, '近 12 周'], [26, '26 周'], [52, '52 周']]
    const CN_OFFSET_MS = 8 * 3600 * 1000
    const DAY_MS = 86400000
    const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六']

    const cnDateKey = (ms) => {
      const d = new Date(ms + CN_OFFSET_MS)
      return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0')
    }
    const cnDayOfWeek = (ms) => new Date(ms + CN_OFFSET_MS).getUTCDay()

    /** 按当日 token 总量相对最大值分 4 档；0 表示没有用量。 */
    function heatLevel(tokens, max) {
      if (!(tokens > 0) || !(max > 0)) return 0
      const ratio = tokens / max
      if (ratio <= 0.25) return 1
      if (ratio <= 0.5) return 2
      if (ratio <= 0.75) return 3
      return 4
    }

    /** Token 热力图：按北京时间的自然日画方格，悬停显示当天 tokens / 峰谷 / 金额。 */
    function Heatmap({ daily }) {
      const [weeks, setWeeks] = React.useState(12)
      const byDate = new Map()
      ;(Array.isArray(daily) ? daily : []).forEach((d) => { if (d && d.date) byDate.set(String(d.date), d) })
      const todayStart = Math.floor((Date.now() + CN_OFFSET_MS) / DAY_MS) * DAY_MS - CN_OFFSET_MS
      const mondayBack = (cnDayOfWeek(todayStart) + 6) % 7
      const startMs = todayStart - (weeks * 7 - 1) * DAY_MS - mondayBack * DAY_MS
      const dayCount = Math.round((todayStart - startMs) / DAY_MS) + 1
      const cells = []
      let max = 0
      for (let i = 0; i < dayCount; i += 1) {
        const ms = startMs + i * DAY_MS
        const key = cnDateKey(ms)
        const day = byDate.get(key) || null
        const tokens = num(day && day.totalTokens)
        if (tokens > max) max = tokens
        cells.push({ key, day, tokens, dow: cnDayOfWeek(ms) })
      }
      const weekCount = Math.ceil(cells.length / 7)
      const monthMarks = []
      let lastMonth = ''
      for (let w = 0; w < weekCount; w += 1) {
        const first = cells[w * 7]
        const monthKey = first ? first.key.slice(0, 7) : ''
        if (monthKey && monthKey !== lastMonth) { monthMarks.push(monthKey); lastMonth = monthKey } else monthMarks.push('')
      }
      const activeDays = cells.filter((c) => c.tokens > 0).length
      const sumTokens = cells.reduce((acc, c) => acc + c.tokens, 0)
      const tooltipOf = (c) => {
        const lines = [c.key + ' 周' + WEEK_CN[c.dow]]
        if (!c.day) {
          lines.push('无记录')
          return lines
        }
        lines.push('tokens ' + fmtInt(c.tokens) + '（' + fmtTokens(c.tokens) + '）')
        lines.push('调用 ' + fmtInt(c.day.calls) + ' 次 · 估算 ' + fmtCost(c.day.estimatedCost))
        if (c.day.peakTokens !== undefined || c.day.offpeakTokens !== undefined) {
          lines.push('峰段 ' + fmtTokens(num(c.day.peakTokens)) + ' · 谷段 ' + fmtTokens(num(c.day.offpeakTokens)))
        }
        if (c.day.cacheHitRate !== null && c.day.cacheHitRate !== undefined) lines.push('缓存命中 ' + fmtPct(c.day.cacheHitRate))
        if (c.day.fromSnapshot) lines.push('（数字含历史快照）')
        return lines
      }
      return h('div', { className: 'dac-heatwrap' },
        h('div', { className: 'dac-chips dac-heatchips' },
          HEAT_RANGES.map(([n, label]) => h('button', {
            key: 'w' + n,
            type: 'button',
            className: 'dac-chip',
            'data-on': weeks === n ? '1' : '0',
            onClick: () => setWeeks(n),
          }, label)),
          h('div', { className: 'dac-spacer' }),
          h('span', { className: 'dac-sub' }, '有记录 ' + activeDays + ' 天 · 合计 ' + fmtTokens(sumTokens))),
        h('div', { className: 'dac-heat' },
          h('div', { className: 'dac-heatdow' },
            ['一', '', '三', '', '五', '', ''].map((t, i) => h('div', { key: 'dw' + i, className: 'dac-heatdowcell' }, t))),
          h('div', { className: 'dac-heatmain' },
            h('div', { className: 'dac-heatmonths', style: { gridTemplateColumns: 'repeat(' + weekCount + ', 12px)' } },
              monthMarks.map((m, i) => h('div', { key: 'mo' + i, className: 'dac-heatmonth' }, m ? Number(m.slice(5, 7)) + '月' : ''))),
            h('div', { className: 'dac-heatgrid', style: { gridTemplateColumns: 'repeat(' + weekCount + ', 12px)' } },
              cells.map((c) => h('div', {
                key: c.key,
                className: 'dac-heatcell',
                'data-lv': String(heatLevel(c.tokens, max)),
                'aria-label': c.key + ' ' + fmtInt(c.tokens) + ' tokens',
              }, h('div', { className: 'dac-heattip' },
                tooltipOf(c).map((line, i) => h('div', { key: 'l' + i, className: i === 0 ? 'dac-heattiphd' : null }, line)))))))),
        h('div', { className: 'dac-heatlegend' },
          h('span', null, '少'),
          [0, 1, 2, 3, 4].map((lv) => h('i', { key: 'lg' + lv, className: 'dac-heatcell dac-heatswatch', 'data-lv': String(lv) })),
          h('span', null, '多'),
          h('span', { className: 'dac-sub', style: { marginLeft: '10px' } }, '按北京时间的自然日；颜色深浅按当日 token 总量分 4 档')))
    }

    const draftFromPrice = (m) => ({
      provider: String((m && m.provider) || ''),
      providerName: String((m && m.providerName) || ''),
      model: String((m && m.model) || ''),
      input: String(m && m.input !== undefined ? m.input : ''),
      cacheRead: String(m && m.cacheRead !== undefined ? m.cacheRead : ''),
      cacheWrite: String(m && m.cacheWrite !== undefined ? m.cacheWrite : ''),
      output: String(m && m.output !== undefined ? m.output : ''),
      offpeak: String(m && m.offpeak !== undefined ? m.offpeak : ''),
    })
    /** 价目行的供应商键：'' 表示通用（不限供应商），其他按不区分大小写比较。 */
    const priceProviderKey = (m) => String((m && m.provider) || '').trim().toLowerCase()
    const priceProviderLabel = (m) => {
      const id = String((m && m.provider) || '').trim()
      if (!id) return '通用（不限供应商）'
      return String((m && m.providerName) || '').trim() || id
    }
    /** 价目唯一键：同一模型允许在不同供应商下各有一条价格。 */
    const priceRowKey = (provider, model) => String(provider || '').trim().toLowerCase() + '\u0000' + String(model || '').trim().toLowerCase()
    /** 与 lib/pricing.js 的 ALIBABA_PROVIDER_IDS 保持一致：百炼闲时默认 5 折。 */
    const isAlibabaPriceProvider = (id) => ['alibaba-cn', 'alibaba'].includes(String(id || '').trim().toLowerCase())

    /** models.dev 导入弹窗：拉目录 → 选提供商 → 填汇率预览 → 并入草稿（仍需点保存价目表）。 */
    function ModelsDevImportModal({ localModels, onClose, onApply }) {
      const [catalog, setCatalog] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [providerId, setProviderId] = React.useState('')
      const [rate, setRate] = React.useState('7.2')
      const [picked, setPicked] = React.useState({})
      const [query, setQuery] = React.useState('')
      const [reloadKey, setReloadKey] = React.useState(0)
      const [forceTick, setForceTick] = React.useState(0)
      const [meta, setMeta] = React.useState(null)
      /* 推荐供应商时按「模型名」看本地已有多少同名项；是否已存在则必须同供应商才算。 */
      const localIds = new Set((localModels || []).map((m) => String((m && m.model) || '').toLowerCase()))
      const localProviderIds = new Set((localModels || [])
        .filter((m) => m && String(m.provider || '').trim() && priceProviderKey(m) === String(providerId || '').trim().toLowerCase())
        .map((m) => String(m.model || '').toLowerCase()))
      const recommend = (providers) => {
        if (!providers || !providers.length) return ''
        let best = providers[0]
        let bestScore = -1
        for (const p of providers) {
          const hit = p.models.reduce((n, m) => n + (localIds.has(String(m.id).toLowerCase()) ? 1 : 0), 0)
          const official = p.id === 'alibaba-cn' ? 30000 : p.id === 'alibaba' ? 29000 : p.id === 'deepseek' ? 28000 : 0
          const score = hit * 100000 + official + Math.min(999, p.modelCount)
          if (score > bestScore) { best = p; bestScore = score }
        }
        return best.id
      }
      React.useEffect(() => {
        let alive = true
        setLoading(true)
        setError(null)
        fetch(MODELS_DEV_URL + (forceTick > 0 ? '?force=1' : ''), { cache: 'no-store' })
          .then((r) => r.json())
          .then((out) => {
            if (!alive) return
            if (!out || !out.ok || !out.catalog) throw new Error((out && out.error) || 'models.dev 目录读取失败')
            setCatalog(out.catalog)
            setMeta({ warning: out.warning || '', fromCache: !!out.fromCache, fetchedAt: out.catalog.fetchedAt || '' })
            setProviderId((prev) => (prev && out.catalog.providers.some((p) => p.id === prev) ? prev : recommend(out.catalog.providers)))
            setLoading(false)
          })
          .catch((err) => {
            if (!alive) return
            setError(String((err && err.message) || err))
            setLoading(false)
          })
        return () => { alive = false }
      }, [reloadKey])
      const providers = (catalog && catalog.providers) || []
      const provider = providers.find((p) => p.id === providerId) || null
      const room = Math.max(0, MAX_PRICE_ROWS - (localModels || []).length)
      const selectedModels = provider ? provider.models.filter((m) => !!picked[m.id]) : []
      const newSelected = selectedModels.filter((m) => !localProviderIds.has(m.id.toLowerCase())).length
      const rateNum = Number(rate)
      const rateOk = Number.isFinite(rateNum) && rateNum > 0
      React.useEffect(() => {
        if (!provider) { setPicked({}); return }
        const ids = []
        for (const m of provider.models) if (localProviderIds.has(m.id.toLowerCase())) ids.push(m.id)
        let left = room
        for (const m of provider.models) {
          if (left <= 0) break
          if (ids.includes(m.id)) continue
          ids.push(m.id)
          left -= 1
        }
        setPicked(Object.fromEntries(ids.map((id) => [id, true])))
      }, [providerId, catalog])
      const toggle = (id) => {
        const on = !!picked[id]
        const exists = localProviderIds.has(id.toLowerCase())
        if (!on && !exists && newSelected >= room) return
        setPicked((prev) => {
          const next = { ...prev }
          if (on) delete next[id]
          else next[id] = true
          return next
        })
      }
      const selectAllPossible = () => {
        if (!provider) return
        const ids = provider.models.filter((m) => localProviderIds.has(m.id.toLowerCase())).map((m) => m.id)
        let left = room
        for (const m of provider.models) {
          if (left <= 0) break
          if (ids.includes(m.id)) continue
          ids.push(m.id)
          left -= 1
        }
        setPicked(Object.fromEntries(ids.map((id) => [id, true])))
      }
      const apply = () => {
        if (!provider || !selectedModels.length || !rateOk) return
        const merged = (localModels || []).map(draftFromPrice)
        const byKey = new Map(merged.map((r) => [priceRowKey(r.provider, r.model), r]))
        const cny = (v) => String(Math.round(v * rateNum * 1e6) / 1e6)
        /* 阿里云百炼忙时原价、闲时 5 折；其他供应商的闲时政策不同，新行默认不打折，用户可逐行改。 */
        const defaultOffpeak = isAlibabaPriceProvider(provider.id) ? '0.5' : '1'
        for (const m of selectedModels) {
          const key = priceRowKey(provider.id, m.id)
          const old = byKey.get(key)
          if (old) {
            old.input = cny(m.input)
            old.cacheRead = cny(m.cacheRead)
            old.cacheWrite = cny(m.cacheWrite)
            old.output = cny(m.output)
            old.provider = provider.id
            old.providerName = provider.name || ''
          } else {
            const row = { provider: provider.id, providerName: provider.name || '', model: m.id, input: cny(m.input), cacheRead: cny(m.cacheRead), cacheWrite: cny(m.cacheWrite), output: cny(m.output), offpeak: defaultOffpeak }
            merged.push(row)
            byKey.set(key, row)
          }
        }
        onApply(merged, selectedModels.length, rateNum)
      }
      const q = query.trim().toLowerCase()
      const shownModels = provider ? provider.models.filter((m) => !q || m.id.toLowerCase().includes(q) || String(m.name).toLowerCase().includes(q)) : []
      return h(Modal, {
        title: '从 models.dev 导入模型单价',
        onClose,
        footer: [
          h('div', { key: 'n', className: 'dac-sub' }, provider ? ('已选 ' + selectedModels.length + ' / ' + provider.modelCount + ' 个模型') : '等待目录'),
          h('div', { key: 'sp', className: 'dac-spacer' }),
          h('button', { key: 'c', type: 'button', className: 'dac-btn', onClick: onClose }, '取消'),
          h('button', { key: 'a', type: 'button', className: 'dac-btn dac-primary', disabled: loading || !rateOk || !selectedModels.length, onClick: apply }, '填入价目表'),
        ],
      },
        h('div', null,
          h('div', { className: 'dac-note', style: { marginBottom: 10 } },
            'models.dev 是社区维护的公开价目目录，单价单位是美元 / 百万 tokens。选一个提供商，确认汇率后把选中的模型换算成人民币填入本地价目表草稿；确认前不会改任何已保存价格。'),
          loading && !catalog ? h('div', { className: 'dac-empty' }, '正在从 models.dev 读取目录…首次可能需要几十秒') : null,
          error ? h('div', { className: 'dac-note dac-bad', style: { marginBottom: 8 } }, '获取 models.dev 失败：' + error + ' ',
            h('button', { className: 'dac-btn', type: 'button', disabled: loading, onClick: () => { setForceTick((v) => v + 1); setReloadKey((k) => k + 1) } }, '重试')) : null,
          meta && meta.warning ? h('div', { className: 'dac-note', style: { color: '#e8a33d', marginBottom: 8 } }, '\u26a0 ' + meta.warning) : null,
          catalog ? h('div', null,
            h('div', { className: 'dac-importbar' },
              h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
                h('label', { className: 'dac-label' }, '提供商（共 ' + catalog.providerCount + ' 个 · ' + catalog.modelCount + ' 个有价模型）'),
                h('select', { className: 'dac-input', value: providerId, disabled: loading, onChange: (e) => { setProviderId(e.target.value); setQuery('') } },
                  providers.map((p) => h('option', { key: p.id, value: p.id }, p.name + '（' + p.modelCount + '）· ' + p.id)))),
              h('div', { style: { flex: '0 0 138px' } },
                h('label', { className: 'dac-label' }, '汇率（1 USD = ? CNY）'),
                h('input', { className: 'dac-input', type: 'number', min: 0, step: 'any', value: rate, disabled: loading, onChange: (e) => setRate(e.target.value) }))),
            h('div', { className: 'dac-row', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' } },
              h('input', { className: 'dac-input', style: { flex: '1 1 160px', minWidth: 0 }, value: query, placeholder: '搜索模型 ID 或名称', spellCheck: false, onChange: (e) => setQuery(e.target.value) }),
              h('button', { className: 'dac-btn', type: 'button', onClick: selectAllPossible, disabled: !provider }, '尽量全选'),
              h('button', { className: 'dac-btn', type: 'button', onClick: () => setPicked({}), disabled: !provider }, '清空'),
              h('button', { className: 'dac-btn', type: 'button', disabled: loading, title: '忽略 12 小时缓存，重新从 models.dev 获取', onClick: () => { setForceTick((v) => v + 1); setReloadKey((k) => k + 1) } }, loading ? '读取中…' : '刷新目录')),
            provider
              ? h('div', { className: 'dac-note', style: { marginBottom: 6, opacity: 0.85 } },
                  '本地价目表还有 ' + room + ' 个空位；同供应商的同名模型会更新单价但保留你原来的闲时折扣，不同供应商（或通用）的同名价目互不影响。新模型默认闲时折扣：阿里云百炼（alibaba-cn / alibaba）5 折，其他供应商 10 折（不打折）。本目录不含任何供应商的忙闲时折扣，请按实际政策检查。'
                  + (meta && meta.fromCache ? ' 当前使用本机缓存（' + String(meta.fetchedAt || '').replace('T', ' ').slice(0, 19) + '）。' : ''))
              : null,
            provider
              ? h('div', { className: 'dac-tblwrap dac-tblscroll', style: { maxHeight: '320px' } },
                  h('table', { className: 'dac-tbl', style: { minWidth: '620px' } },
                    h('thead', null, h('tr', null,
                      h('th', null, '选'),
                      h('th', null, '模型 ID / 名称'),
                      h('th', { className: 'dac-num' }, '输入'),
                      h('th', { className: 'dac-num' }, '缓存读'),
                      h('th', { className: 'dac-num' }, '缓存写'),
                      h('th', { className: 'dac-num' }, '输出'),
                      h('th', { className: 'dac-num' }, '折合 CNY'))),
                    h('tbody', null, shownModels.map((m) => {
                      const on = !!picked[m.id]
                      const exists = localProviderIds.has(m.id.toLowerCase())
                      const blocked = !on && !exists && newSelected >= room
                      return h('tr', { key: m.id },
                        h('td', null, h('input', { type: 'checkbox', checked: on, disabled: loading || blocked, title: blocked ? '价目表最多 ' + MAX_PRICE_ROWS + ' 行，先移除一些模型' : '', onChange: () => toggle(m.id), 'aria-label': '选择 ' + m.id })),
                        h('td', null,
                          h('div', { style: { fontWeight: 550, wordBreak: 'break-all' } }, m.id, exists ? h('span', { className: 'dac-badge', style: { marginLeft: 6 } }, '本供应商已有') : null),
                          m.name && m.name !== m.id ? h('div', { className: 'dac-sub', style: { marginTop: 2 } }, m.name) : null),
                        h('td', { className: 'dac-num' }, '$' + m.input),
                        h('td', { className: 'dac-num' }, '$' + m.cacheRead),
                        h('td', { className: 'dac-num' }, '$' + m.cacheWrite),
                        h('td', { className: 'dac-num' }, '$' + m.output),
                        h('td', { className: 'dac-num' }, rateOk ? '¥' + (Math.round(m.input * rateNum * 1e4) / 1e4) + ' / ¥' + (Math.round(m.output * rateNum * 1e4) / 1e4) : '—'))
                    }))))
              : null,
            provider && shownModels.length === 0 ? h('div', { className: 'dac-empty' }, '没有匹配的模型') : null,
            provider && provider.doc ? h('div', { className: 'dac-note', style: { marginTop: 8, opacity: 0.75 } }, '目录来源：models.dev · 提供商文档：' + provider.doc) : null)
            : null,
          h('div', { className: 'dac-note', style: { marginTop: 10, opacity: 0.8 } },
            '说明：models.dev 没有提供缓存读/写价时，本弹窗会按「输入」价占位（即不假设缓存有折扣）；这里的换算汇率只是手动填写的一个数，不会联网查询实时汇率。导入后仍需点「保存价目表」才会生效。')))
    }

    /**
     * 多机用量合并：导出本机快照 / 导入其它电脑快照 / 开关合并显示。
     * 只合并 token、调用次数、估算金额；账单、余额、代金券来自阿里云账号，天然跨机一致。
     */
    function MergeCard({ data, onChanged }) {
      const info = data && data.merge ? data.merge : { on: true, max: 12, items: [] }
      const local = (data && data.local) || { totals: (data && data.totals) || {} }
      const items = Array.isArray(info.items) ? info.items : []
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const fileRef = React.useRef(null)
      const post = (payload) => fetch(SETTINGS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).then((r) => r.json())
      const doExport = () => {
        if (busy) return
        setBusy(true)
        setMsg('')
        fetch(USAGE_URL + '?snapshot=1&days=all&refresh=1', { cache: 'no-store' })
          .then((r) => r.json())
          .then((out) => {
            if (!out || !out.ok || !out.snapshot) throw new Error((out && out.error) || '导出失败')
            const snap = out.snapshot
            const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = 'dsh-usage-' + String(snap.machine || 'machine').replace(/[^\w.-]+/g, '_') + '-' + String(snap.generatedAt || '').slice(0, 10) + '.json'
            document.body.appendChild(a)
            a.click()
            a.remove()
            setTimeout(() => URL.revokeObjectURL(url), 2000)
            setMsg('已导出 ' + (snap.machine || '本机') + ' 的用量快照，复制到另一台电脑导入即可。')
            setBusy(false)
          })
          .catch((err) => { setMsg('导出失败：' + String((err && err.message) || err)); setBusy(false) })
      }
      const doImport = (e) => {
        const file = e.target.files && e.target.files[0]
        if (!file) return
        setBusy(true)
        setMsg('')
        file.text()
          .then((text) => {
            let snap
            try { snap = JSON.parse(text) } catch { throw new Error('文件不是有效的 JSON') }
            return post({ action: 'usage-import', snapshot: snap })
          })
          .then((out) => {
            if (!out || !out.ok) throw new Error((out && out.error) || '导入失败')
            setMsg('已导入 ' + (out.imported && out.imported.machine ? out.imported.machine : '该电脑') + ' 的用量。')
            setBusy(false)
            if (onChanged) onChanged()
          })
          .catch((err) => { setMsg('导入失败：' + String((err && err.message) || err)); setBusy(false) })
        if (fileRef.current) fileRef.current.value = ''
      }
      const toggle = () => {
        if (busy) return
        setBusy(true)
        setMsg('')
        post({ action: 'prefs', usageMerge: !(info.on !== false) })
          .then((out) => { if (!out || !out.ok) throw new Error((out && out.error) || '切换失败'); setBusy(false); if (onChanged) onChanged() })
          .catch((err) => { setMsg(String((err && err.message) || err)); setBusy(false) })
      }
      const remove = (machine) => {
        if (busy) return
        setBusy(true)
        setMsg('')
        post({ action: 'usage-import-remove', machine })
          .then((out) => { if (!out || !out.ok) throw new Error((out && out.error) || '删除失败'); setBusy(false); if (onChanged) onChanged() })
          .catch((err) => { setMsg(String((err && err.message) || err)); setBusy(false) })
      }
      const row = (name, totals, sub, extra) => h('div', { key: 'm:' + name, className: 'dac-row', style: { flexWrap: 'wrap', gap: '8px', padding: '6px 0', borderTop: '1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.12))' } },
        h('div', { style: { minWidth: '150px', flex: '1 1 150px' } },
          h('div', { style: { fontWeight: 600 } }, name),
          h('div', { className: 'dac-sub' }, sub)),
        h('div', { className: 'dac-sub' },
          fmtInt((totals && totals.calls) || 0) + ' 次 · ' + fmtTokens((totals && totals.totalTokens) || 0) + ' · 估算 ' + fmtCost((totals && totals.estimatedCost) || 0)),
        extra || null)
      const mergeApplied = info.applied !== false
      return h(Collapse, { id: 'usage-merge', title: '多机用量合并', sub: items.length ? ((mergeApplied ? '已接入 ' : '已导入 ') + items.length + ' 台其它电脑' + (info.on === false ? ' · 当前未合并' : (!mergeApplied ? ' · 当前口径不合并' : ''))) : '把其它电脑的用量也加进来', defaultOpen: false },
        h('div', { className: 'dac-sub', style: { marginBottom: '8px', lineHeight: 1.6 } },
          '两台电脑用同一个账号时：余额、代金券、流水、明细和账单金额都来自阿里云账号，本来就一致；只有这里的「用量 / token / 会话」是本机统计。想在一台机器上看到两台合计的 token 用量，就导出另一台的快照、拿到这台导入。合并只加 token、调用次数和估算金额，不影响账单。'),
        h('div', { className: 'dac-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: doExport }, '导出本机用量'),
          h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => { if (fileRef.current) fileRef.current.click() } }, '导入其它电脑用量'),
          h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: doImport }),
          h('div', { className: 'dac-spacer' }),
          h('label', { className: 'dac-sub', style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: info.on !== false, disabled: busy, onChange: toggle }),
            '合并显示')),
        msg ? h('div', { className: 'dac-sub', style: { margin: '6px 0' } }, msg) : null,
        (!mergeApplied && info.note) ? h('div', { className: 'dac-note', style: { margin: '6px 0' } }, info.note) : null,
        h('div', { style: { marginTop: '6px' } },
          row('本机 · ' + (data.machine || '这台电脑'), local.totals, '本机会话统计', null),
          items.map((it) => row(it.machine + ' · 导入', it.totals,
            '导出 ' + stampText(it.generatedAt) + (it.addedAt ? ' · 导入于 ' + stampText(it.addedAt) : ''),
            h('button', { className: 'dac-btn dac-btnmini', type: 'button', disabled: busy, onClick: () => remove(it.machine) }, '移除')))),
        h('div', { className: 'dac-sub', style: { marginTop: '6px' } },
          '最多合并 ' + (info.max || 12) + ' 台电脑；同一台电脑再次导入会覆盖旧快照。会话成本估算只列本机会话，不含导入机器。'))
    }

    /**
     * 模型价目表：查看 / 编辑本地估算单价，保存后重新计算会话成本。
     * 价目表由插件自己的 lib/pricing.js 落盘，与 DSH 或阿里云配置无关。
     */
    function PricingCard({ onSaved }) {
      const [pricing, setPricing] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [editing, setEditing] = React.useState(false)
      const [rows, setRows] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const [reloadKey, setReloadKey] = React.useState(0)
      const [importOpen, setImportOpen] = React.useState(false)
      /* 只读视图按供应商筛选；'' = 通用，'all' = 全部。 */
      const [providerFilter, setProviderFilter] = React.useState('all')

      React.useEffect(() => {
        let alive = true
        setLoading(true)
        setError(null)
        fetch(PRICING_URL, { cache: 'no-store' })
          .then((r) => r.json())
          .then((out) => {
            if (!alive) return
            if (!out || !out.ok || !out.pricing) throw new Error((out && out.error) || '价目表读取失败')
            setPricing(out.pricing)
            setLoading(false)
          })
          .catch((err) => {
            if (!alive) return
            setError(String((err && err.message) || err))
            setLoading(false)
          })
        return () => { alive = false }
      }, [reloadKey])

      const beginEdit = () => {
        if (!pricing) return
        setRows((pricing.models || []).map(draftFromPrice))
        setMsg(null)
        setEditing(true)
      }
      const cancelEdit = () => {
        if (busy) return
        setEditing(false)
        setRows([])
        setMsg(null)
      }
      const addRow = () => {
        if (busy) return
        setRows((prev) => prev.length >= MAX_PRICE_ROWS ? prev : prev.concat([{ provider: '', providerName: '', model: '', input: '', cacheRead: '', cacheWrite: '', output: '', offpeak: '0.5' }]))
      }
      const removeRow = (i) => {
        if (busy) return
        setRows((prev) => prev.filter((_, j) => j !== i))
      }
      const updateDraft = (i, field, value) => {
        /* 手改供应商 ID 后不再沿用旧的展示名；导入的友好名称只在 provider 未改时保留。 */
        if (field === 'provider') setRows((prev) => prev.map((r, j) => (j === i ? Object.assign({}, r, { provider: value, providerName: '' }) : r)))
        else
        setRows((prev) => prev.map((r, j) => (j === i ? Object.assign({}, r, { [field]: value }) : r)))
      }
      const save = () => {
        if (busy) return
        setBusy(true)
        setMsg(null)
        fetch(PRICING_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            models: rows.map((r) => ({
              provider: r.provider,
              providerName: r.providerName,
              model: r.model,
              input: r.input,
              cacheRead: r.cacheRead,
              cacheWrite: r.cacheWrite,
              output: r.output,
              offpeak: r.offpeak,
            })),
          }),
        })
          .then((r) => r.json())
          .then((out) => {
            if (!out || !out.ok) {
              setMsg({ ok: false, text: (out && out.error) || '保存失败' })
              return
            }
            setPricing(out.pricing)
            setRows((out.pricing.models || []).map(draftFromPrice))
            setEditing(false)
            setMsg({ ok: true, text: '价目表已保存，成本估算已按新价目刷新' })
            if (typeof onSaved === 'function') onSaved()
          })
          .catch((err) => setMsg({ ok: false, text: '保存失败：' + String((err && err.message) || err) }))
          .then(() => setBusy(false))
      }
      const beginImport = () => {
        if (busy || !pricing) return
        setRows((pricing.models || []).map(draftFromPrice))
        setMsg(null)
        setImportOpen(true)
      }
      const applyImport = (merged, count, rate) => {
        setRows(merged.map(draftFromPrice))
        setEditing(true)
        setImportOpen(false)
        setMsg({ ok: true, text: '已从 models.dev 填入 ' + count + ' 个模型（按 1 USD = ' + rate + ' 元换算）。请检查下方单价后点「保存价目表」使其生效。' })
      }

      const modelCount = pricing && pricing.models ? pricing.models.length : 0
      /* 供应商筛选按价目实际出现的供应商生成；providerName 只是展示名，不参与匹配。 */
      const providerGroups = []
      for (const m of (pricing && pricing.models) || []) {
        const key = priceProviderKey(m)
        let g = providerGroups.find((x) => x.key === key)
        if (!g) { g = { key, label: priceProviderLabel(m), count: 0 }; providerGroups.push(g) }
        else if (!m.providerName && g.label !== m.provider) {
          /* 同一供应商已有导入名称时保持它 */
        }
        g.count += 1
      }
      const activeProvider = providerFilter === 'all' || providerGroups.some((g) => g.key === providerFilter) ? providerFilter : 'all'
      const shownPrices = ((pricing && pricing.models) || []).filter((m) => activeProvider === 'all' || priceProviderKey(m) === activeProvider)
      return h('div', { className: 'dac-card' },
        h('div', { className: 'dac-row', style: { marginBottom: '10px', flexWrap: 'wrap' } },
          h('div', { className: 'dac-h', style: { margin: 0 } }, '模型价目表'),
          h('span', { className: 'dac-sub' }, '本地估算单价 · ' + modelCount + ' / ' + MAX_PRICE_ROWS + ' 个模型'),
          h('div', { className: 'dac-spacer' }),
          pricing && !editing
            ? [
                h('button', { key: 'import', className: 'dac-btn', type: 'button', disabled: busy, onClick: beginImport }, '从 models.dev 导入'),
                h('button', { key: 'edit', className: 'dac-btn', type: 'button', disabled: busy, onClick: beginEdit }, '编辑价目表'),
              ]
            : null),
        loading && !pricing ? h('div', { className: 'dac-note' }, '正在读取价目表…') : null,
        error
          ? h('div', { className: 'dac-note dac-bad' }, '价目表读取失败：' + error + ' ',
            h('button', { className: 'dac-btn', type: 'button', disabled: loading, onClick: () => setReloadKey((k) => k + 1) }, '重试'))
          : null,
        pricing && !editing
          ? (modelCount === 0
            ? h('div', { className: 'dac-empty' }, '价目表为空：保存前所有调用都会记为「未定价」。')
            : h('div', null,
              h('div', { className: 'dac-chips dac-priceproviders', style: { marginBottom: '8px' }, role: 'tablist', 'aria-label': '按供应商筛选模型价目' },
                h('button', { key: 'all', type: 'button', role: 'tab', 'aria-selected': activeProvider === 'all' ? 'true' : 'false', className: 'dac-chip', 'data-on': activeProvider === 'all' ? '1' : '0', onClick: () => setProviderFilter('all') }, '全部供应商 (' + modelCount + ')'),
                providerGroups.map((g) => h('button', {
                  key: g.key === '' ? '__generic__' : g.key, type: 'button', role: 'tab', 'aria-selected': activeProvider === g.key ? 'true' : 'false',
                  className: 'dac-chip', 'data-on': activeProvider === g.key ? '1' : '0', title: g.key ? g.label + ' · ' + g.key : '供应商留空的通用价目，可匹配任意供应商的调用',
                  onClick: () => setProviderFilter(g.key),
                }, g.label + ' (' + g.count + ')'))),
              h('div', { className: 'dac-tblwrap dac-tblscroll' },
              h('table', { className: 'dac-tbl', style: { minWidth: '680px' } },
                h('thead', null, h('tr', null,
                  h('th', null, '供应商'),
                  h('th', null, '模型'),
                  PRICE_FIELDS.map((f) => h('th', { key: f.field, className: 'dac-num' }, f.label)))),
                h('tbody', null, shownPrices.map((m, i) => h('tr', { key: priceRowKey(m.provider, m.model) + ':' + i },
                  h('td', null,
                    h('div', { className: 'dac-priceprovname' }, priceProviderLabel(m)),
                    m.provider && m.providerName ? h('div', { className: 'dac-sub' }, m.provider) : null),
                  h('td', null, m.model),
                  h('td', { className: 'dac-num' }, fmtPrice(m.input)),
                  h('td', { className: 'dac-num' }, fmtPrice(m.cacheRead)),
                  h('td', { className: 'dac-num' }, fmtPrice(m.cacheWrite)),
                  h('td', { className: 'dac-num' }, fmtPrice(m.output)),
                  h('td', { className: 'dac-num' }, discountLabel(m.offpeak)))))))))
          : null,
        pricing && editing
          ? h('div', { className: 'dac-priceedits' },
            rows.length === 0 ? h('div', { className: 'dac-note' }, '还没有模型：点击下方「添加模型」录入单价。') : null,
            rows.map((r, i) => h('div', { key: i, className: 'dac-priceedit' },
              h('div', { className: 'dac-row', style: { marginBottom: '8px', alignItems: 'flex-end' } },
                h('div', { style: { flex: '0 1 190px', minWidth: 0 } },
                  h('label', { className: 'dac-label' }, '供应商 ID'),
                  h('input', {
                    className: 'dac-input',
                    value: r.provider,
                    placeholder: '如 alibaba-cn；留空 = 通用',
                    spellCheck: false,
                    disabled: busy,
                    'data-field': 'provider',
                    onChange: (e) => updateDraft(i, 'provider', e.target.value),
                  })),
                h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
                  h('label', { className: 'dac-label' }, '模型 ID'),
                  h('input', {
                    className: 'dac-input',
                    value: r.model,
                    placeholder: '例如 deepseek-v4.1-flash-1214',
                    spellCheck: false,
                    disabled: busy,
                    onChange: (e) => updateDraft(i, 'model', e.target.value),
                  })),
                h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: () => removeRow(i) }, '移除')),
              h('div', { className: 'dac-pricegrid' },
                PRICE_FIELDS.map((f) => h('div', { key: f.field },
                  h('label', { className: 'dac-label' }, f.label),
                  h('input', {
                    className: 'dac-input',
                    type: 'number',
                    min: 0,
                    step: 'any',
                    inputMode: 'decimal',
                    value: r[f.field],
                    placeholder: f.hint,
                    disabled: busy,
                    onChange: (e) => updateDraft(i, f.field, e.target.value),
                  })))))),
            h('div', { className: 'dac-row', style: { marginTop: '10px', flexWrap: 'wrap' } },
              h('button', { className: 'dac-btn', type: 'button', disabled: busy || rows.length >= MAX_PRICE_ROWS, onClick: addRow }, '添加模型'),
              h('span', { className: 'dac-sub' }, rows.length + ' / ' + MAX_PRICE_ROWS + ' 行'),
              h('div', { className: 'dac-spacer' }),
              h('button', { className: 'dac-btn', type: 'button', disabled: busy, onClick: cancelEdit }, '取消'),
              h('button', { className: 'dac-btn dac-primary', type: 'button', disabled: busy, onClick: save }, busy ? '保存中…' : '保存价目表')))
          : null,
        msg ? h('div', { className: 'dac-note ' + (msg.ok ? 'dac-ok' : 'dac-bad'), style: { marginTop: '10px' } }, msg.text) : null,
        importOpen && pricing ? h(ModelsDevImportModal, { localModels: pricing.models || [], onClose: () => setImportOpen(false), onApply: applyImport }) : null,
        h('div', { className: 'dac-note', style: { marginTop: '10px' } },
          '单位：元 / 百万 tokens。「闲时折扣」是乘数：0.5 表示闲时 5 折，1 表示闲时不打折。',
          '价目按供应商区分：同一模型可以分别为不同供应商保存不同价格。估算时先按调用的 provider 匹配；常见阿里云写法（aliyun、ali、dashscope、bailian、百炼）会匹配 alibaba-cn（优先）或 alibaba；供应商留空的行作为「通用」价目回退。',
          '目前的忙/闲时段（工作日 09:00–12:00、14:00–18:00 之外，以及周末和法定节假日为闲时）是阿里云百炼的档期规则。第三方供应商的时段和折扣可能不同，它们只是按对应价目行的「闲时折扣」做估算，不等于账单；不想打折可把该行的闲时折扣设为 1。',
          '从 models.dev 导入新模型时，阿里云百炼（alibaba-cn / alibaba）默认填入 5 折闲时，其他供应商默认 10 折；同供应商已有模型会更新单价但保留你原来设置的闲时折扣，其他供应商的同名模型不受影响。',
          '「从 models.dev 导入」会把该网站的美元标价按你填的汇率换算成人民币后填入草稿；是否保存由你决定，本插件不会自动联网改价。',
          '这里只做本地估算，实际扣费以阿里云账单为准。'))
    }

    /** 待用的用量查询参数：先读 30 秒服务端缓存，手动刷新才强制重扫磁盘。 */
    function UsageView({ refreshNonce }) {
      const [days, setDays] = React.useState('all')
      const accsForDefault = useAccounts()
      const cloudDefault = (accsForDefault && accsForDefault.prefs && accsForDefault.prefs.usageCloudDefault === false) ? 'all' : 'aliyun'
      const [cloud, setCloud] = React.useState('all')
      const cloudTouched = React.useRef(false)
      const [fullMode, setFullMode] = React.useState(true)
      React.useEffect(() => {
        if (!accsForDefault || !accsForDefault.loaded || cloudTouched.current || fullMode) return
        if (cloudDefault !== cloud) { setCloud(cloudDefault); setShowAll(false); setExpanded('') }
      }, [accsForDefault && accsForDefault.loaded, cloudDefault, fullMode])
      const [reloadKey, setReloadKey] = React.useState(0)
      const [state, setState] = React.useState({ data: null, loading: true, error: null })
      const [expanded, setExpanded] = React.useState('')
      const [showAll, setShowAll] = React.useState(false)
      const [q, setQ] = React.useState('')
      const seenRefresh = React.useRef(refreshNonce)
      const seenReload = React.useRef(reloadKey)

      React.useEffect(() => {
        let alive = true
        const manual = seenRefresh.current !== refreshNonce || seenReload.current !== reloadKey
        seenRefresh.current = refreshNonce
        seenReload.current = reloadKey
        setState((s) => ({ data: s.data, loading: true, error: null }))
        const url = USAGE_URL + '?days=' + encodeURIComponent(days) + '&cloud=' + encodeURIComponent(cloud) + (manual ? '&refresh=1' : '') + (fullMode ? '&full=1' : '')
        fetch(url, { cache: 'no-store' })
          .then((r) => r.json())
          .then((out) => {
            if (!alive) return
            if (!out || typeof out !== 'object') throw new Error('用量接口没有返回数据')
            setState({ data: out, loading: false, error: null })
          })
          .catch((e) => {
            if (!alive) return
            setState({ data: null, loading: false, error: String((e && e.message) || e) })
          })
        return () => { alive = false }
      }, [days, cloud, refreshNonce, reloadKey, fullMode])

      const toolbar = h('div', { className: 'dac-filters' },
        h('div', { className: 'dac-fld' },
          h('span', { className: 'dac-fldlab' }, '云归属'),
          h(Select, {
            value: cloud,
            options: [['aliyun', '阿里云'], ['all', '全部云']],
            onChange: (v) => { cloudTouched.current = true; setCloud(v); setShowAll(false); setExpanded('') },
          })),
        h('div', { className: 'dac-fld' },
          h('span', { className: 'dac-fldlab' }, '统计范围'),
          h(Select, {
            value: days,
            options: [['7', '近 7 天'], ['30', '近 30 天'], ['90', '近 90 天'], ['all', '全部']],
            onChange: (v) => { setDays(v); setShowAll(false); setExpanded('') },
          })),
        h('div', { className: 'dac-spacer' }),
        state.loading && state.data ? h('span', { className: 'dac-sub' }, '正在刷新用量…') : null,
        h('button', {
          className: 'dac-btn' + (fullMode ? ' dac-primary' : ''),
          type: 'button',
          'data-fullmode': fullMode ? '1' : '0',
          title: '与 DSH 内置的会话统计使用完全相同的范围：全部历史、全部供应商、不排除来源、全部时间、不叠加每日快照。这是默认口径；切回后只统计安装之后、排除其他来源，并按当前云归属筛选。',
          onClick: () => {
            const next = !fullMode
            setFullMode(next)
            if (next) { setDays('all'); setCloud('all') }
            else { setDays('30'); setCloud(cloudDefault); cloudTouched.current = false }
            setShowAll(false); setExpanded('')
          },
        }, fullMode ? '切回安装后统计' : '与 DSH 内置对齐（全历史）'))

      const data = state.data
      if (!data) {
        return h('div', null, toolbar,
          h('div', { className: 'dac-empty' }, state.loading ? '正在读取本机会话用量…' : '用量读取失败：' + state.error))
      }
      if (data.ok === false) {
        return h('div', null, toolbar,
          h('div', { className: 'dac-empty' }, '用量读取失败：' + String(data.error || '当前 DSH 无法提供会话统计')),
          h(PricingCard, { onSaved: () => setReloadKey((k) => k + 1) }))
      }

      const t = data.totals || {}
      const calls = num(t.calls)
      const totalTokens = num(t.totalTokens)
      const unpriced = num(t.unpricedCalls)
      const priced = num(t.pricedCalls)
      const sessions = Array.isArray(data.sessions) ? data.sessions : []
      const models = Array.isArray(data.models) ? data.models : []
      const daily = Array.isArray(data.daily) ? data.daily : []
      const bills = data.bills && typeof data.bills === 'object' ? data.bills : {}
      const filteredSessions = q.trim()
        ? sessions.filter((s) => (String(s.title || '') + ' ' + String(s.id || '')).toLowerCase().includes(q.trim().toLowerCase()))
        : sessions
      const shownSessions = showAll ? filteredSessions : filteredSessions.slice(0, 12)
      const sessionErrors = Array.isArray(data.errors) ? data.errors : []
      const providerInfo = data.provider && typeof data.provider === 'object' ? data.provider : {}
      const excluded = Array.isArray(providerInfo.excluded) ? providerInfo.excluded : []
      const unknownProviders = Array.isArray(providerInfo.unknownProviders) ? providerInfo.unknownProviders : []
      const scopeLabel = providerInfo.label || (cloud === 'aliyun' ? '阿里云' : '全部云')
      const assignProvider = (provider, target) => {
        fetch(SETTINGS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'provider-map', provider, cloud: target }),
        })
          .then((r) => r.json())
          .then((out) => { if (out && out.ok) setReloadKey((k) => k + 1) })
          .catch(() => { /* 归档失败留在原状，用户可重试 */ })
      }
      const excludedText = excluded.map((e) => (e.label || e.cloud || '未识别') + ' ' + fmtInt(e.calls) + ' 次 / ' + fmtTokens(e.totalTokens)).join('、')
      const raw = data.rawTotals && typeof data.rawTotals === 'object' ? data.rawTotals : { calls: 0, totalTokens: 0, sessions: 0 }
      const omitted = data.omitted && typeof data.omitted === 'object' ? data.omitted : {}
      const beforeStart = omitted.beforeStart || { calls: 0, totalTokens: 0 }
      const dropped = omitted.excludedProviders || { calls: 0, totalTokens: 0, names: [] }
      const rawOtherClouds = Math.max(0, num(raw.totalTokens) - num(t.totalTokens) - num(beforeStart.totalTokens) - num(dropped.totalTokens))
      const rawOtherCloudCalls = Math.max(0, num(raw.calls) - calls - num(beforeStart.calls) - num(dropped.calls))
      const reconcile = h('div', { className: 'dac-note', 'data-tone': 'info', 'data-reconcile': fullMode ? 'full' : 'scoped' },
        fullMode
          ? h('div', null,
            h('strong', null, '全历史核对口径：'),
            '已放开统计起点、来源排除和每日快照，扫描到 ' + fmtInt(num(raw.sessions)) + ' 个会话、' + fmtInt(num(raw.calls)) + ' 次调用、' + fmtInt(num(raw.totalTokens)) + ' tokens。当前页合计为 '
              + fmtInt(calls) + ' 次 / ' + fmtInt(totalTokens) + ' tokens'
              + (cloud !== 'all' ? '（当前仍选了「' + scopeLabel + '」，切换为全部云才与内置面板完全一致）' : '（已包含全部供应商，可与 DSH 内置的单个会话统计逐会话核对）') + '。')
          : h('div', null,
            h('strong', null, '为什么和 DSH 内置不一样：'),
            '内置统计是「单个会话的全历史 token」，没有金额；当前采用「安装后统计」口径，只算' + (data.usageStartAuto ? '首次安装时刻 ' + (data.usageStartLabel || data.usageStart) + ' 之后' : '手动起点 ' + (data.usageStartLabel || data.usageStart) + ' 之后')
              + '、且按云归属和来源排除筛选后的调用。扫描原始历史 ' + fmtInt(num(raw.calls)) + ' 次 / ' + fmtInt(num(raw.totalTokens)) + ' tokens，其中起点前 '
              + fmtInt(num(beforeStart.calls)) + ' 次 / ' + fmtInt(num(beforeStart.totalTokens)) + ' tokens'
              + (num(dropped.calls) > 0 ? '、排除来源 ' + fmtInt(num(dropped.calls)) + ' 次 / ' + fmtInt(num(dropped.totalTokens)) + ' tokens' : '')
              + (rawOtherCloudCalls > 0 ? '、按当前云归属筛选掉 ' + fmtInt(rawOtherCloudCalls) + ' 次 / ' + fmtInt(rawOtherClouds) + ' tokens' : '')
              + ' 未计入；当前显示 ' + fmtInt(calls) + ' 次 / ' + fmtInt(totalTokens) + ' tokens。起点前的历史不是漏算，按云与来源筛选是刻意选择的统计口径；要与 DSH 内置完全同范围，可点上方「与 DSH 内置对齐（全历史）」。'))
      const scopeNotice = (cloud !== 'all' && excluded.length > 0)
        ? h('div', { className: 'dac-note' },
          '已按「' + scopeLabel + '」筛选，以下调用未计入：' + excludedText + '。',
          h('button', { className: 'dac-btn dac-btnmini', type: 'button', style: { marginLeft: '8px' }, onClick: () => setCloud('all') }, '改为全部云查看'),
          unknownProviders.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { className: 'dac-sub', style: { marginBottom: '4px' } },
                '这些 provider 无法自动识别，默认不计入阿里云口径；若确实属于阿里云，可点「算阿里云」并入统计。若不属于阿里云、想在任何口径下都排除，可在设置「排除的来源」里填入它的名称：'),
              unknownProviders.slice(0, 8).map((u) => h('div', { key: 'u:' + u.provider, className: 'dac-row', style: { flexWrap: 'wrap', gap: '6px', marginBottom: '4px' } },
                h('span', { className: 'dac-mono' }, u.provider),
                h('span', { className: 'dac-sub' }, fmtInt(u.calls) + ' 次 / ' + fmtTokens(u.totalTokens)),
                h('div', { className: 'dac-spacer' }),
                h('button', { className: 'dac-btn dac-btnmini', type: 'button', onClick: () => assignProvider(u.provider, 'aliyun') }, '算阿里云'))))
            : null)
        : null

      const stats = h('div', { className: 'dac-stats' },
        h('div', { className: 'dac-stat' },
          h('div', { className: 'dac-statlabel' }, '调用次数'),
          h('div', { className: 'dac-statval' }, fmtInt(calls)),
          h('div', { className: 'dac-statsub' }, calls > 0 ? (unpriced > 0 ? '已定价 ' + fmtInt(priced) + ' 次 · 未定价 ' + fmtInt(unpriced) + ' 次' : '全部已匹配价目') : '所选范围内暂无调用')),
        h('div', { className: 'dac-stat' },
          h('div', { className: 'dac-statlabel' }, '总 tokens'),
          h('div', { className: 'dac-statval' }, fmtInt(totalTokens)),
          h('div', { className: 'dac-statsub' }, '约 ' + fmtTokens(totalTokens) + ' · 推理 ' + fmtInt(t.reasoningTokens) + ' tokens')),
        h('div', { className: 'dac-stat' },
          h('div', { className: 'dac-statlabel' }, '缓存命中率'),
          h('div', { className: 'dac-statval' }, fmtPct(t.cacheHitRate)),
          h('div', { className: 'dac-statsub' }, '缓存读 ' + fmtTokens(t.cacheReadTokens) + ' · 缓存写 ' + fmtTokens(t.cacheWriteTokens))),
        h('div', { className: 'dac-stat' },
          h('div', { className: 'dac-statlabel' }, '估算花费（非账单）'),
          h('div', { className: 'dac-statval' }, fmtCost(t.estimatedCost)),
          h('div', { className: 'dac-statsub' }, calls > 0 ? (unpriced > 0 ? '含 ' + fmtInt(priced) + ' 次已定价调用；' + fmtInt(unpriced) + ' 次未匹配价目，未计入' : '已覆盖全部 ' + fmtInt(calls) + ' 次调用') : '暂无调用')))

      /* 热力图始终显示：没有调用时也给空网格 + 说明，否则用户找不到这个卡片。 */
      const mergeCard = h(MergeCard, { data, onChanged: () => setReloadKey((k) => k + 1) })
      const mergeNote = (data.merge && data.merge.applied)
        ? h('div', { className: 'dac-note', 'data-tone': 'info' },
          '已合并 ' + data.merge.items.length + ' 台其它电脑的用量（' + data.merge.items.map((it) => it.machine).join('、') + '）；上方调用次数、总 tokens、估算花费为各机之和，会话列表仍是本机。')
        : (data.merge && data.merge.items && data.merge.items.length && data.merge.note
          ? h('div', { className: 'dac-note', 'data-tone': 'info' }, data.merge.note)
          : null)
      const heatStartToday = () => {
        fetch(SETTINGS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'prefs', usageStart: cnDateKey(Date.now()) }),
        })
          .then((r) => r.json())
          .then((out) => { if (out && out.ok) setReloadKey((k) => k + 1) })
          .catch(() => { /* 失败保持原状，用户可去设置页改 */ })
      }
      const heatEmpty = h('div', null,
        h('div', { className: 'dac-sub', style: { marginBottom: '8px' } },
          '本页统计起点为 ' + (data.usageStartLabel || data.usageStart || '未设置') + '，当前范围内没有模型调用，热力图暂时是空白的（有调用的那天才会着色）。'),
        h('button', { className: 'dac-btn', type: 'button', onClick: heatStartToday }, '改为从今天开始统计'))
      const heatCard = h(Collapse, { id: 'usage-heat', title: 'Token 热力图', sub: '按天 · 悬停看当日明细' },
        daily.length === 0 ? heatEmpty : null,
        h(Heatmap, { daily }))

      const tokenBreakdown = h(Collapse, { id: 'usage-token', title: 'Token 构成', sub: fmtTokens(totalTokens) },
        h('div', { className: 'dac-sub', style: { marginBottom: '8px' } }, '来自本机会话记录中的模型 usage 字段，已缓存的输入不再按未缓存输入重复计数。'),
        TOKEN_PARTS.map((p) => {
          const v = num(t[p.key])
          const pct = totalTokens > 0 ? (v / totalTokens * 100) : 0
          return h('div', { key: p.key, className: 'dac-kv' },
            h('span', null, h('i', { className: 'dac-dot', style: { background: p.color } }), p.label),
            h('span', null, fmtInt(v) + ' tokens' + (totalTokens > 0 ? ' · ' + pct.toFixed(1) + '%' : '')))
        }),
        h('div', { className: 'dac-kv', style: { fontWeight: 600, borderTop: '1px solid var(--dsw-alias-separator-primary,rgba(127,127,127,.18))', marginTop: '4px', paddingTop: '6px' } },
          h('span', null, '合计'),
          h('span', null, fmtInt(totalTokens) + ' tokens')))

      const trendCard = daily.length > 0
        ? h(Collapse, { id: 'usage-trend', title: '每日 token 趋势', sub: daily.length + ' 天' },
          h('div', { className: 'dac-sub', style: { marginBottom: '8px' } }, '按天堆叠展示未缓存输入、缓存读、缓存写与输出；悬停单日柱可查看精确数量与估算花费。'),
          h(TokenTrend, { daily }))
        : null

      const modelCard = models.length > 0
        ? h(Collapse, { id: 'usage-models', title: '模型用量与估算', sub: models.length + ' 个模型', defaultOpen: false },
          h('div', { className: 'dac-tblwrap dac-tblscroll' },
            h('table', { className: 'dac-tbl', style: { minWidth: '760px' } },
              h('thead', null, h('tr', null,
                h('th', null, '模型'),
                h('th', { className: 'dac-num' }, '调用'),
                h('th', { className: 'dac-num' }, '总 tokens'),
                h('th', { className: 'dac-num' }, '未缓存输入'),
                h('th', { className: 'dac-num' }, '缓存读'),
                h('th', { className: 'dac-num' }, '缓存写'),
                h('th', { className: 'dac-num' }, '输出'),
                h('th', { className: 'dac-num' }, '命中率'),
                h('th', { className: 'dac-num' }, '估算花费'))),
              h('tbody', null, models.map((m, i) => h('tr', { key: (m.model || 'unknown') + ':' + i },
                h('td', null, m.model || '未知模型'),
                h('td', { className: 'dac-num' }, fmtInt(m.calls)),
                h('td', { className: 'dac-num' }, fmtInt(m.totalTokens)),
                h('td', { className: 'dac-num' }, fmtInt(m.inputTokens)),
                h('td', { className: 'dac-num' }, fmtInt(m.cacheReadTokens)),
                h('td', { className: 'dac-num' }, fmtInt(m.cacheWriteTokens)),
                h('td', { className: 'dac-num' }, fmtInt(m.outputTokens)),
                h('td', { className: 'dac-num' }, fmtPct(m.cacheHitRate)),
                h('td', { className: 'dac-num' }, num(m.pricedCalls) > 0 ? fmtCost(m.estimatedCost) : '未定价')))))))
        : null

      const billDays = bills && typeof bills === 'object' ? bills : {}
      const gapDays = []
      /* 表格渲染时会把缺口日期填进 gapDays，所以这里用函数延迟取文案。 */
      const dailyNote = () =>
        '账单¥ 取自阿里云当前账号同日账单（T+1 出账，出账后不变）；覆盖率 = 本机记录 ÷ 账单 token，低于 90% 说明当天有会话记录缺失或被删除。'
        + (gapDays.length
          ? ' 有 ' + gapDays.length + ' 天低于 90%：' + gapDays.slice(0, 5).join('、') + (gapDays.length > 5 ? ' 等' : '') + '。'
          : '')
        + (data.billNote ? ' ' + data.billNote : '')
        + ' 标 ⓘ 的日期本机记录已缺失，数字取自历史快照。'
      const dailyTotal = daily.reduce((a, d) => {
        a.calls += num(d.calls)
        a.totalTokens += num(d.totalTokens)
        a.inputTokens += num(d.inputTokens)
        a.cacheReadTokens += num(d.cacheReadTokens)
        a.cacheWriteTokens += num(d.cacheWriteTokens)
        a.outputTokens += num(d.outputTokens)
        a.estimatedCost += num(d.estimatedCost)
        const bd = billDays[d.date]
        if (bd) { a.billedDays += 1; a.billedGross += num(bd.gross) }
        return a
      }, { calls: 0, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, estimatedCost: 0, billedGross: 0, billedDays: 0 })
      const dailyCard = daily.length > 0
        ? h(Collapse, { id: 'usage-daily', title: '每日用量明细', sub: daily.length + ' 天 · 账单对照', defaultOpen: false },
          data.usageStart
            ? h('div', { className: 'dac-note', 'data-tone': 'info' }, fullMode
              ? '当前为全历史核对模式：包含安装前的全部可读取会话，不套用每日快照；退出后恢复为只统计安装后。'
              : '统计自 ' + (data.usageStartLabel || data.usageStart) + (data.usageStartAuto ? '（自动：插件首次运行的精确时刻）' : '（手动设置：当天 00:00）') + ' 起；该时刻之前的调用不计入。')
            : null,
          (data.excludedProviders && data.excludedProviders.length && num(data.excludedProviderCalls) > 0)
            ? h('div', { className: 'dac-note', 'data-tone': 'info' }, '已排除来源 ' + data.excludedProviders.join('、') + ' 的 ' + fmtInt(data.excludedProviderCalls) + ' 次调用（不计入用量与费用）。')
            : null,
          h('div', { className: 'dac-tblwrap dac-tblscroll' },
            h('table', { className: 'dac-tbl', style: { minWidth: '920px' } },
              h('thead', null, h('tr', null,
                h('th', null, '日期'),
                h('th', { className: 'dac-num' }, '调用'),
                h('th', { className: 'dac-num' }, '总 tokens'),
                h('th', { className: 'dac-num' }, '未缓存输入'),
                h('th', { className: 'dac-num' }, '缓存读'),
                h('th', { className: 'dac-num' }, '缓存写'),
                h('th', { className: 'dac-num' }, '输出'),
                h('th', { className: 'dac-num' }, '估算花费'),
                h('th', { className: 'dac-num' }, '账单¥'),
                h('th', { className: 'dac-num' }, '覆盖率'))),
              h('tbody', null, daily.slice().reverse().map((d) => {
                const bd = billDays[d.date]
                const billTokens = bd ? num(bd.tokens) : 0
                const cov = billTokens > 0 ? (num(d.totalTokens) / billTokens) * 100 : null
                if (cov !== null && cov < 90) gapDays.push(d.date)
                return h('tr', { key: d.date },
                  h('td', null, d.date + (d.fromSnapshot ? ' ⓘ' : '')),
                  h('td', { className: 'dac-num' }, fmtInt(d.calls)),
                  h('td', { className: 'dac-num' }, fmtInt(d.totalTokens)),
                  h('td', { className: 'dac-num' }, fmtInt(d.inputTokens)),
                  h('td', { className: 'dac-num' }, fmtInt(d.cacheReadTokens)),
                  h('td', { className: 'dac-num' }, fmtInt(d.cacheWriteTokens)),
                  h('td', { className: 'dac-num' }, fmtInt(d.outputTokens)),
                  h('td', { className: 'dac-num' }, fmtCost(d.estimatedCost)),
                  h('td', { className: 'dac-num' }, bd ? fmtCost(bd.gross) : '—'),
                  h('td', { className: 'dac-num' }, cov === null ? '—' : fmtPct(cov)))
              })),
              h('tfoot', null, h('tr', { className: 'dac-totalrow', 'data-total': '1' },
                h('td', null, '合计（' + fmtInt(daily.length) + ' 天）'),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.calls)),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.totalTokens)),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.inputTokens)),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.cacheReadTokens)),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.cacheWriteTokens)),
                h('td', { className: 'dac-num' }, fmtInt(dailyTotal.outputTokens)),
                h('td', { className: 'dac-num' }, fmtCost(dailyTotal.estimatedCost)),
                h('td', { className: 'dac-num' }, dailyTotal.billedDays > 0 ? fmtCost(dailyTotal.billedGross) + '（' + fmtInt(dailyTotal.billedDays) + ' 天）' : '—'),
                h('td', { className: 'dac-num' }, '—')))),
          h('div', { className: 'dac-sub', style: { marginTop: '6px', lineHeight: '1.6' } }, dailyNote())))
        : null

      const sessionRows = []
      shownSessions.forEach((s) => {
        const id = String(s.id || '')
        const open = expanded === id
        const title = s.title || '（无标题会话）'
        const modelsText = (s.byModel || []).map((m) => m.model || '未知模型').join('、')
        const cloudText = (s.byCloud || []).length > 1
          ? '· ' + (s.byCloud || []).map((c) => (c.label || c.cloud) + ' ' + fmtTokens(c.totalTokens)).join(' / ')
          : ''
        sessionRows.push(h('tr', {
          key: 's:' + id,
          className: 'dac-sesstr' + (open ? ' dac-open' : ''),
          onClick: () => setExpanded(open ? '' : id),
        },
          h('td', null,
            h('div', { className: 'dac-sesstitle' },
              h('span', { className: 'dac-caret' }, open ? '▾' : '▸'),
              h('span', null, title),
              num(s.delegationDepth) > 0 ? h('span', { className: 'dac-badge' }, '子会话') : null),
            h('div', { className: 'dac-sessmeta' },
              (modelsText || '未记录模型') + ' · ' + stampText(s.lastActivityAt) + (cloudText ? ' ' + cloudText : ''),
              s.allTimeTotalTokens !== undefined
                ? ' · 内置口径（全历史全部云）' + fmtInt(s.allTimeCalls) + ' 次 / ' + fmtInt(s.allTimeTotalTokens) + ' tokens'
                : '')),
          h('td', { className: 'dac-num' }, fmtInt(s.calls)),
          h('td', { className: 'dac-num' }, fmtInt(s.totalTokens)),
          h('td', { className: 'dac-num' }, fmtPct(s.cacheHitRate)),
          h('td', { className: 'dac-num' }, num(s.pricedCalls) > 0 ? fmtCost(s.estimatedCost) : '未定价')))
        if (open) {
          sessionRows.push(h('tr', { key: 'd:' + id, className: 'dac-sessdetailrow' },
            h('td', { colSpan: 5 },
              h('div', { className: 'dac-sessdetail' },
                h('div', { className: 'dac-sub', style: { marginBottom: '6px', overflowWrap: 'anywhere' } },
                  '会话 ID：' + id + (s.cwd ? ' · 目录：' + s.cwd : '')),
                (s.byCloud || []).length > 1
                  ? h('div', { className: 'dac-sub', style: { marginBottom: '6px' } },
                    '云拆分：' + (s.byCloud || []).map((c) => (c.label || c.cloud) + ' ' + fmtTokens(c.totalTokens)).join(' · '))
                  : null,
                (s.byModel || []).length === 0
                  ? h('div', { className: 'dac-sub' }, '没有模型明细')
                  : (s.byModel || []).map((m, i) => h('div', { key: (m.model || 'unknown') + ':' + i, className: 'dac-sessmodel' },
                    h('div', { className: 'dac-row' },
                      h('span', { style: { fontWeight: 600 } }, m.model || '未知模型'),
                      h('div', { className: 'dac-spacer' }),
                      h('span', { className: 'dac-sub' },
                        num(m.pricedCalls) > 0
                          ? '估算 ' + fmtCost(m.estimatedCost) + (num(m.unpricedCalls) > 0 ? '（另有 ' + fmtInt(m.unpricedCalls) + ' 次未计价）' : '')
                          : '未匹配价目')),
                    h('div', { className: 'dac-sub' },
                      '调用 ' + fmtInt(m.calls) + ' 次 · 未缓存输入 ' + fmtInt(m.inputTokens) + ' · 缓存读 ' + fmtInt(m.cacheReadTokens) + ' · 缓存写 ' + fmtInt(m.cacheWriteTokens) + ' · 输出 ' + fmtInt(m.outputTokens) + ' · 命中率 ' + fmtPct(m.cacheHitRate))))))))
        }
      })

      const sessionCard = h(Collapse, {
        id: 'usage-sessions',
        title: '会话成本估算',
        sub: '共 ' + fmtInt(sessions.length) + ' 个会话'
          + (filteredSessions.length !== sessions.length ? ' · 匹配 ' + fmtInt(filteredSessions.length) + ' 个' : '')
          + (filteredSessions.length > 12 ? ' · 当前显示' + (showAll ? '全部' : '前 12 个') : ''),
        right: h('button', { className: 'dac-btn', type: 'button', disabled: state.loading, onClick: () => setReloadKey((k) => k + 1) }, state.loading ? '读取中…' : '重新扫描'),
      },
        h('div', { className: 'dac-search', style: { marginBottom: '8px' } },
          h('input', { className: 'dac-input', type: 'search', value: q, placeholder: '按会话标题或 ID 搜索', onChange: (e) => { setQ(e.target.value); setShowAll(true) }, style: { maxWidth: '320px' } }),
          q ? h('button', { className: 'dac-btn dac-btnmini', type: 'button', onClick: () => setQ('') }, '清空') : null),
        h('div', { className: 'dac-sub', style: { marginBottom: '8px' } }, '金额为按上方价目表计算的估算值，不等于阿里云账单；点击会话行可查看按模型的明细。'),
        filteredSessions.length === 0
          ? h('div', { className: 'dac-empty' }, calls > 0 ? '所选范围内没有按会话聚合的数据。' : '所选范围内没有模型调用记录。')
          : h('div', { className: 'dac-tblwrap dac-tblscroll' },
            h('table', { className: 'dac-tbl', style: { minWidth: '600px' } },
              h('thead', null, h('tr', null,
                h('th', null, '会话'),
                h('th', { className: 'dac-num' }, '调用'),
                h('th', { className: 'dac-num' }, '总 tokens'),
                h('th', { className: 'dac-num' }, '缓存命中率'),
                h('th', { className: 'dac-num' }, '估算花费'))),
              h('tbody', null, sessionRows))),
        filteredSessions.length > 12
          ? h('div', { style: { marginTop: '10px' } },
            h('button', { className: 'dac-btn', type: 'button', onClick: () => setShowAll((v) => !v) },
              showAll ? '收起会话列表' : '显示全部 ' + filteredSessions.length + ' 个会话'))
          : null)

      return h('div', null,
        toolbar,
        reconcile,
        scopeNotice,
        h('div', { className: 'dac-note' },
          '成本估算依据本机会话记录与下方可编辑价目表，仅供参考，不等于阿里云账单。' +
          (cloud === 'aliyun' ? ' 当前只统计识别为阿里云的调用，未识别的其它来源已排除。' : ' 当前统计全部云的调用。'),
          calls > 0 && unpriced > 0 ? ' 有 ' + fmtInt(unpriced) + ' 次调用的模型未匹配到价目，未计入估算金额。' : ''),
        h('div', { className: 'dac-sub', style: { marginBottom: '10px', lineHeight: 1.6 } },
          '扫描 ' + fmtInt(data.sessionsTotal) + ' 个会话' +
          (num(data.failedSessions) > 0 ? '（' + fmtInt(data.failedSessions) + ' 个读取失败，已跳过）' : '') +
          ' · 范围 ' + (data.range && data.range.from ? data.range.from : '—') + ' 至 ' + (data.range && data.range.to ? data.range.to : '—') +
          ' · 扫描于 ' + stampText(data.scannedAt) + '，耗时 ' + fmtInt(data.scanMs) + ' ms' +
          (data.fromCache ? ' · 命中服务端缓存' : '') +
          (data.pricingUpdatedAt ? ' · 价目表更新于 ' + stampText(data.pricingUpdatedAt) : '')),
        sessionErrors.length > 0
          ? h('div', { className: 'dac-note dac-bad' }, '部分会话读取失败：' + sessionErrors.slice(0, 3).map((e) => e && e.message ? e.message : String(e)).join('；') + (sessionErrors.length > 3 ? ' …' : ''))
          : null,
        stats,
        mergeNote,
        mergeCard,
        heatCard,
        tokenBreakdown,
        trendCard,
        modelCard,
        dailyCard,
        sessionCard,
        h(PricingCard, { onSaved: () => setReloadKey((k) => k + 1) }))
    }

    /* ---------------------------------------------------------------- 整页 */

    function PanelPage() {
      const st = useStore()
      const accs = useAccounts()
      const [tab, setTab] = React.useState('detail')
      const [usageRefresh, setUsageRefresh] = React.useState(0)
      const close = () => {
        try { const layout = ctxRef.current && ctxRef.current.get('layout'); if (layout && layout.selectPanel) layout.selectPanel(null) } catch { /* 忽略 */ }
      }
      return h('div', { className: 'dac-root' },
        h(StyleOnce),
        h('div', { className: 'dac-head' },
          h('div', { className: 'dac-title' }, '阿里云余额'),
          h('button', { className: 'dac-iconbtn', title: '刷新', onClick: () => { if (tab === 'usage') setUsageRefresh((n) => n + 1); else load(true) } }, '↻'),
          h('button', { className: 'dac-iconbtn', title: '关闭', onClick: close }, '✕')),
        h('div', { className: 'dac-tabs' },
          h('button', { className: 'dac-tab', 'data-on': tab === 'detail' ? '1' : '0', onClick: () => setTab('detail') }, '明细'),
          h('button', { className: 'dac-tab', 'data-on': tab === 'flows' ? '1' : '0', onClick: () => setTab('flows') }, '流水'),
          h('button', { className: 'dac-tab', 'data-on': tab === 'usage' ? '1' : '0', onClick: () => setTab('usage') }, '用量'),
          h('button', { className: 'dac-tab', 'data-on': tab === 'settings' ? '1' : '0', onClick: () => setTab('settings') }, '设置')),
        tab === 'detail' ? h('div', { className: 'dac-accbar' },
          AccountPickers({ accs }),
          h('div', { className: 'dac-spacer' }),
          h('span', { className: 'dac-sub' }, accs.list.length > 1 ? groupByAccount(accs.list).length + ' 个阿里云账号 · ' + accs.list.length + ' 个 RAM 用户' : '')) : null,
        h('div', { className: 'dac-body' },
          tab === 'detail'
            ? h(DetailView, { payload: st.payload, loading: st.loading, error: st.error, onRefresh: () => load(true), onGoSettings: () => setTab('settings') })
            : tab === 'flows'
              ? h(FlowsView, { onGoSettings: () => setTab('settings') })
              : tab === 'usage'
                ? h(UsageView, { refreshNonce: usageRefresh })
                : h(SettingsView, null)))
    }

    /* ctx 供整页的关闭按钮使用（每次 apply 覆盖）。 */
    const ctxRef = { current: null }

    /* ---------------------------------------------------------------- 注册 */

    function apply(ctx) {
      ctxRef.current = ctx
      const slots = ctx.slots
      const offs = []
      try {
        offs.push(slots.inject('sidebar.panellist', () => slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: () => ((accStore.prefs && accStore.prefs.layout) === 'icon' ? '' : '第三方余额') },
          RowIcon,
        ), 'dsh-aliyun-credit: sidebar row'))
      } catch (err) { /* 老宿主没有该席位就不显示行 */ }
      try {
        offs.push(slots.inject('sidebar.panellist.trailing', () => slots.register(
          { name: 'sidebar.panellist.trailing', id: PANEL_ID },
          RowTrailing,
        ), 'dsh-aliyun-credit: sidebar row trailing'))
      } catch (err) { /* 同上 */ }
      try {
        offs.push(slots.inject('main', () => slots.register(
          { name: 'main', key: PANEL_ID },
          PanelPage,
        ), 'dsh-aliyun-credit: main page'))
      } catch (err) { /* 同上 */ }

      ctx.effect(() => () => {
        for (const off of offs.splice(0)) {
          try { if (typeof off === 'function') off() } catch { /* 忽略 */ }
        }
      }, 'dsh-aliyun-credit: slots')
    }

    return { inject: ['slots', 'layout'], apply, __test: { aggregateFlows, splitPeriods, store, load, setAccount, BarChart, FlowsView, DetailView, SettingsView, UsageView, PricingCard, MergeCard, TokenTrend, Heatmap, heatLevel, PanelPage, ModelsDevImportModal, holidayCalendarMonths, holidayOnlyGroups, fmtInt, fmtTokens, fmtCost, fmtPct, ACCOUNTS, sortedAccountGroups, accStore, ui, loadAccounts } }
  },
})

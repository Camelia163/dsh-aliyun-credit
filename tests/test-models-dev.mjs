/**
 * models.dev 价目目录：规范化、筛选零价、缺失缓存价占位、缓存读写与降级。
 * 运行：node tests/test-models-dev.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MODELS_DEV_CACHE_FILE,
  loadModelsDevCache,
  loadModelsDevCatalog,
  modelsDevCachePath,
  normalizeModelsDev,
  saveModelsDevCache,
} from '../lib/models-dev.js'

let passed = 0
const ok = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name) }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-models-dev-'))
const NOW = Date.parse('2026-12-21T12:00:00.000Z')

const raw = {
  zeta: {
    id: 'zeta', name: 'Zeta Cloud', doc: 'https://zeta.example/docs',
    models: {
      'zeta-big': { id: 'zeta-big', name: 'Zeta Big', cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 2.5 } },
      'zeta-small': { id: 'zeta-small', name: 'Zeta Small', cost: { input: 0.1, output: 0.4 } },
    },
  },
  alpha: {
    id: 'alpha', name: 'Alpha AI', doc: 'https://alpha.example',
    models: {
      'alpha-1': { id: 'alpha-1', name: 'Alpha One', cost: { input: 0.3, output: 1.2, cache_read: 0.006 } },
      'alpha-2': { id: 'alpha-2', name: 'Alpha Two', cost: { input: 0.1, output: 0.2 } },
      'alpha-10': { id: 'alpha-10', name: 'Alpha Ten', cost: { input: 0.1, output: 0.2 } },
    },
  },
  'free-plan': {
    id: 'free-plan', name: 'Free Plan', models: {
      'sub-a': { id: 'sub-a', name: 'Sub A', cost: { input: 0, output: 0 } },
      'sub-b': { id: 'sub-b', cost: { input: 0, output: 0, cache_read: 0.01 } },
    },
  },
  nocost: { id: 'nocost', name: 'No Cost', models: { a: { id: 'a' } } },
  broken: { id: 'broken', name: 'Broken', models: null },
}

console.log('[1] normalizeModelsDev')
await ok('只保留带正向价格的模型，零价订阅套餐整家跳过；无价格字段的模型跳过', () => {
  const cat = normalizeModelsDev(raw, '2026-12-21T00:00:00.000Z')
  assert.equal(cat.version, 1)
  assert.equal(cat.source, 'models.dev')
  assert.equal(cat.url, 'https://models.dev/api.json')
  assert.equal(cat.currency, 'USD')
  assert.equal(cat.unit, 'USD / 1M tokens')
  assert.equal(cat.fetchedAt, '2026-12-21T00:00:00.000Z')
  assert.deepEqual(cat.providers.map((p) => p.id), ['alpha', 'zeta'])
  assert.equal(cat.providerCount, 2)
  assert.equal(cat.modelCount, 5)
})
await ok('有缓存读/写价时原样保留；缺失的缓存写按输入价占位并标记 inferredCache', () => {
  const cat = normalizeModelsDev(raw, 'x')
  const zeta = cat.providers.find((p) => p.id === 'zeta')
  const big = zeta.models.find((m) => m.id === 'zeta-big')
  const small = zeta.models.find((m) => m.id === 'zeta-small')
  assert.deepEqual({ ...big }, { id: 'zeta-big', name: 'Zeta Big', input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5, inferredCache: false })
  assert.deepEqual({ ...small }, { id: 'zeta-small', name: 'Zeta Small', input: 0.1, output: 0.4, cacheRead: 0.1, cacheWrite: 0.1, inferredCache: true })
})
await ok('缺失缓存读按输入价占位，已有缓存写保留', () => {
  const cat = normalizeModelsDev(raw, 'x')
  const one = cat.providers.find((p) => p.id === 'alpha').models.find((m) => m.id === 'alpha-1')
  assert.equal(one.cacheRead, 0.006)
  assert.equal(one.cacheWrite, 0.3)
  assert.equal(one.inferredCache, true)
})
await ok('富余位数四舍五入到 6 位小数，模型和提供商按名称稳定排序', () => {
  const cat = normalizeModelsDev({
    p: { id: 'p', name: 'P', models: {
      b: { id: 'b', cost: { input: 0.1234567, output: 0.0000004 } },
      a: { id: 'a', cost: { input: '0.5', output: '1.5' } },
    } },
  }, 'x')
  assert.deepEqual(cat.providers[0].models.map((m) => m.id), ['a', 'b'])
  assert.equal(cat.providers[0].models[1].input, 0.123457)
  assert.equal(cat.providers[0].models[1].output, 0)
})
await ok('非对象或空目录抛错', () => {
  assert.throws(() => normalizeModelsDev(null), /数据格式不正确/)
  assert.throws(() => normalizeModelsDev([]), /数据格式不正确/)
  assert.throws(() => normalizeModelsDev({}), /没有找到带价格的模型/)
  assert.throws(() => normalizeModelsDev({ free: raw['free-plan'] }), /没有找到带价格的模型/)
})

console.log('[2] 缓存读写')
await ok('modelsDevCachePath：显式 home 优先，否则 DSH_HOME，再否则 ~/.dsh', () => {
  assert.equal(modelsDevCachePath('C:/x/home'), path.join('C:/x/home', MODELS_DEV_CACHE_FILE))
  const oldHome = process.env.DSH_HOME
  const oldUser = process.env.HOME
  try {
    process.env.DSH_HOME = 'C:/dsh-home'
    assert.equal(modelsDevCachePath(), path.join('C:/dsh-home', MODELS_DEV_CACHE_FILE))
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    if (oldUser !== undefined) process.env.HOME = oldUser
  }
})
await ok('保存后可读回；损坏/伪造/缺字段的缓存视为没有缓存', () => {
  const dir = tmp()
  const cat = normalizeModelsDev(raw, '2026-12-21T00:00:00.000Z')
  const file = saveModelsDevCache(cat, dir)
  assert.ok(fs.existsSync(file))
  assert.deepEqual(loadModelsDevCache(dir).providers.map((p) => p.id), ['alpha', 'zeta'])
  fs.writeFileSync(file, '{not json', 'utf8')
  assert.equal(loadModelsDevCache(dir), null)
  fs.writeFileSync(file, JSON.stringify({ ...cat, source: 'other' }), 'utf8')
  assert.equal(loadModelsDevCache(dir), null)
  fs.writeFileSync(file, JSON.stringify({ ...cat, providers: [] }), 'utf8')
  assert.equal(loadModelsDevCache(dir), null)
  assert.equal(loadModelsDevCache(path.join(dir, 'missing')), null)
})

console.log('[3] loadModelsDevCatalog')
const raw2 = { beta: { id: 'beta', name: 'Beta', models: { 'b-1': { id: 'b-1', cost: { input: 1, output: 2 } } } } }
const respOf = (body) => ({ ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })
let calls = 0
const countingFetch = async () => { calls++; return respOf(raw2) }
await ok('无缓存时请求上游，规范化并写缓存', async () => {
  const dir = tmp()
  calls = 0
  const out = await loadModelsDevCatalog({ home: dir, now: NOW, fetchImpl: countingFetch })
  assert.equal(calls, 1)
  assert.equal(out.fromCache, false)
  assert.equal(out.stale, false)
  assert.equal(out.catalog.providers[0].id, 'beta')
  assert.ok(fs.existsSync(modelsDevCachePath(dir)))
  assert.equal(out.catalog.fetchedAt, new Date(NOW).toISOString())
})
await ok('12 小时内直接用缓存，不再访问上游', async () => {
  const dir = tmp()
  let n = 0
  const f = async () => { n++; return respOf(raw2) }
  await loadModelsDevCatalog({ home: dir, now: NOW, fetchImpl: f })
  const out = await loadModelsDevCatalog({ home: dir, now: NOW + 3600 * 1000, fetchImpl: f })
  assert.equal(n, 1)
  assert.equal(out.fromCache, true)
  assert.equal(out.stale, false)
})
await ok('force=true 忽略新鲜缓存重新请求，并刷新 fetchedAt 与缓存', async () => {
  const dir = tmp()
  let n = 0
  const f = async () => { n++; return respOf(n === 1 ? raw2 : raw) }
  await loadModelsDevCatalog({ home: dir, now: NOW, fetchImpl: f })
  const out = await loadModelsDevCatalog({ home: dir, now: NOW + 1000, force: true, fetchImpl: f })
  assert.equal(n, 2)
  assert.equal(out.fromCache, false)
  assert.equal(out.catalog.providerCount, 2)
  assert.equal(out.catalog.fetchedAt, new Date(NOW + 1000).toISOString())
  assert.equal(loadModelsDevCache(dir).providerCount, 2)
})
await ok('缓存过期会重新请求；上游失败但有旧缓存时降级返回旧目录并带 warning', async () => {
  const dir = tmp()
  await loadModelsDevCatalog({ home: dir, now: NOW, fetchImpl: async () => respOf(raw2) })
  const out = await loadModelsDevCatalog({ home: dir, now: NOW + 13 * 3600 * 1000, fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) })
  assert.equal(out.fromCache, true)
  assert.equal(out.stale, true)
  assert.equal(out.catalog.providers[0].id, 'beta')
  assert.match(out.warning, /刷新 models\.dev 失败/)
  assert.match(out.warning, /HTTP 503/)
})
await ok('无缓存且上游 HTTP 失败 / 坏 JSON / 网络异常时抛出可读错误', async () => {
  await assert.rejects(loadModelsDevCatalog({ home: tmp(), now: NOW, fetchImpl: async () => ({ ok: false, status: 502 }) }), /访问 models\.dev 失败：.*HTTP 502/)
  await assert.rejects(loadModelsDevCatalog({ home: tmp(), now: NOW, fetchImpl: async () => respOf('<html>oops') }), /不是合法 JSON（可能下载不完整）/)
  await assert.rejects(loadModelsDevCatalog({ home: tmp(), now: NOW, fetchImpl: async () => { throw new Error('socket hang up') } }), /访问 models\.dev 失败：socket hang up/)
})
await ok('坏 JSON 但有旧缓存时同样降级', async () => {
  const dir = tmp()
  await loadModelsDevCatalog({ home: dir, now: NOW, fetchImpl: async () => respOf(raw2) })
  const out = await loadModelsDevCatalog({ home: dir, now: NOW, force: true, fetchImpl: async () => respOf('{"truncated":') })
  assert.equal(out.stale, true)
  assert.match(out.warning, /不是合法 JSON/)
})

fs.rmSync(path.join(os.tmpdir(), 'dsh-models-dev-does-not-exist'), { recursive: true, force: true })
console.log('\n全部通过：' + passed + ' 项')

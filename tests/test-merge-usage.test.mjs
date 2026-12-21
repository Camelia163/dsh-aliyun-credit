/**
 * 多机用量合并的纯函数单测（lib/merge-usage.js + lib/usage-imports.js）。
 * 运行：node tests/test-merge-usage.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SNAPSHOT_KIND,
  applySnapshots,
  buildSnapshot,
  mergeDaily,
  mergeModels,
  sumTotals,
  validateSnapshot,
} from '../lib/merge-usage.js'
import { addImport, loadImports, removeImport, saveImports } from '../lib/usage-imports.js'

let passed = 0
function ok(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ok  ' + name)
  } catch (err) {
    console.error('  FAIL ' + name + '\n       ' + (err && err.message))
    process.exitCode = 1
  }
}

const localPayload = {
  totals: { calls: 4, inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 50, outputTokens: 550, reasoningTokens: 10, estimatedCost: 1.2, pricedCalls: 4, unpricedCalls: 0, peakTokens: 600, offpeakTokens: 400 },
  daily: [{ date: '2026-12-19', calls: 4, inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 50, outputTokens: 550, estimatedCost: 1.2 }],
  models: [{ model: 'deepseek-v4.1-flash-1214', calls: 4, totalTokens: 1000, estimatedCost: 1.2 }],
  sessions: [{ id: 's1', calls: 4 }],
  bills: { '2026-12-19': { gross: 1.1, tokens: 1100 } },
}

ok('buildSnapshot 生成带 kind/version 的快照', () => {
  const snap = buildSnapshot(localPayload, { machine: 'A-PC', now: Date.parse('2026-12-20T10:00:00Z') })
  assert.equal(snap.kind, SNAPSHOT_KIND)
  assert.equal(snap.version, 1)
  assert.equal(snap.machine, 'A-PC')
  assert.equal(snap.totals.totalTokens, 1000)
  assert.equal(snap.daily.length, 1)
  assert.equal(snap.models.length, 1)
})

ok('validateSnapshot 拒绝非本插件快照', () => {
  assert.equal(validateSnapshot(null).ok, false)
  assert.equal(validateSnapshot({ kind: 'x' }).ok, false)
  assert.equal(validateSnapshot({ kind: SNAPSHOT_KIND, totals: {} }).error.includes('daily'), true)
})

ok('validateSnapshot 接受合法快照并清洗缺省机器名', () => {
  const snap = buildSnapshot(localPayload, { machine: '' })
  const out = validateSnapshot(snap)
  assert.equal(out.ok, true)
  assert.equal(out.snapshot.machine, '未命名电脑')
})

ok('sumTotals 相加并重算缓存命中率', () => {
  const a = { calls: 1, inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, estimatedCost: 0.1 }
  const b = { calls: 2, inputTokens: 300, cacheReadTokens: 700, cacheWriteTokens: 0, outputTokens: 0, estimatedCost: 0.2 }
  const t = sumTotals([a, b])
  assert.equal(t.calls, 3)
  assert.equal(t.totalTokens, 1100)
  assert.equal(t.cacheHitRate, 63.64)
  assert.equal(t.estimatedCost, 0.3)
})

ok('mergeDaily 同日相加、按日期排序', () => {
  const one = [{ date: '2026-12-19', calls: 1, inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }]
  const two = [
    { date: '2026-12-19', calls: 2, inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    { date: '2026-12-18', calls: 5, inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  ]
  const out = mergeDaily([one, two])
  assert.deepEqual(out.map((d) => d.date), ['2026-12-18', '2026-12-19'])
  assert.equal(out[1].calls, 3)
  assert.equal(out[1].totalTokens, 30)
})

ok('mergeModels 同名模型相加', () => {
  const out = mergeModels([
    [{ model: 'm1', calls: 1, totalTokens: 100 }],
    [{ model: 'm1', calls: 2, totalTokens: 200 }, { model: 'm2', calls: 1, totalTokens: 50 }],
  ])
  assert.equal(out[0].model, 'm1')
  assert.equal(out[0].calls, 3)
  assert.equal(out[0].totalTokens, 300)
})

ok('applySnapshots 合并且保留本机会话与账单', () => {
  const snap = buildSnapshot(
    { totals: { calls: 6, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, estimatedCost: 0.8 }, daily: [{ date: '2026-12-19', calls: 6, outputTokens: 500, estimatedCost: 0.8 }], models: [] },
    { machine: 'B-PC' }
  )
  const v = validateSnapshot(snap)
  const merged = applySnapshots(localPayload, [v.snapshot])
  assert.equal(merged.totals.calls, 10)
  assert.equal(merged.totals.totalTokens, 1500)
  assert.equal(merged.merged.count, 1)
  assert.equal(merged.merged.machines[0].machine, 'B-PC')
  assert.equal(merged.merged.localTotals.calls, 4)
  assert.deepEqual(merged.sessions, localPayload.sessions)
  assert.deepEqual(merged.bills, localPayload.bills)
  assert.equal(merged.daily[0].calls, 10)
})

ok('applySnapshots 空导入时原样返回', () => {
  assert.equal(applySnapshots(localPayload, []), localPayload)
})

ok('usage-imports：同名机器覆盖、可移除、持久化', () => {
  const home = mkdtempSync(join(tmpdir(), 'dac-merge-'))
  try {
    const doc = loadImports(home)
    assert.equal(doc.items.length, 0)
    assert.equal(addImport(doc, { machine: 'B-PC', totals: { calls: 1 }, daily: [] }).ok, true)
    assert.equal(addImport(doc, { machine: 'B-PC', totals: { calls: 2 }, daily: [] }).ok, true)
    assert.equal(doc.items.length, 1, '同名机器应覆盖')
    assert.equal(doc.items[0].totals.calls, 2)
    assert.equal(addImport(doc, { machine: 'C-PC', totals: { calls: 3 }, daily: [] }).ok, true)
    saveImports(doc, home)
    const back = loadImports(home)
    assert.equal(back.items.length, 2)
    assert.equal(removeImport(back, 'B-PC').ok, true)
    assert.equal(back.items.length, 1)
    assert.equal(removeImport(back, 'B-PC').ok, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

ok('usage-imports：最多 12 台', () => {
  const home = mkdtempSync(join(tmpdir(), 'dac-merge-max-'))
  try {
    const doc = loadImports(home)
    for (let i = 0; i < 12; i++) assert.equal(addImport(doc, { machine: 'PC-' + i, totals: { calls: 1 }, daily: [] }).ok, true)
    const out = addImport(doc, { machine: 'PC-13', totals: { calls: 1 }, daily: [] })
    assert.equal(out.ok, false)
    assert.ok(out.error.includes('最多合并'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

console.log('\n全部通过：' + passed + ' 项')

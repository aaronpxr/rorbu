import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MOBILE_CATALOG, downloadUrl, modelFileName } from './catalog'
import { deltaFrom } from './delta'
import { DISK_RESERVE_BYTES, formatBytes, planDownload } from './downloadPlan'
import { estimateBytes, fitOnDevice, kvCacheBytes, maxContextFor, memoryBudget } from './fit'

const GB = 1024 ** 3

test('memory budget is a conservative share, larger with the iOS entitlement', () => {
  assert.equal(memoryBudget(8 * GB, 'ios', true), Math.floor(8 * GB * 0.6))
  assert.ok(memoryBudget(8 * GB, 'ios', false) < memoryBudget(8 * GB, 'ios', true))
  assert.equal(memoryBudget(8 * GB, 'android', false), 4 * GB)
})

test('a 2 GB model at 4k context fits an 8 GB phone; on 4 GB it does not', () => {
  const need = estimateBytes(2 * GB, 3e9, 4096)
  assert.equal(fitOnDevice(need, memoryBudget(8 * GB, 'ios', true)), 'fits')
  assert.equal(fitOnDevice(need, memoryBudget(4 * GB, 'android', false)), 'too_big')
})

test('KV cache grows linearly with context and assumes GQA', () => {
  assert.equal(kvCacheBytes(3e9, 8192), 2 * kvCacheBytes(3e9, 4096))
  // 36 layers × 8 KV heads × 128 × K+V × f16 × 4096 ≈ 576 MiB, not 2+ GiB.
  assert.ok(kvCacheBytes(3e9, 4096) < 0.6 * GB)
})

test('maxContextFor stays within budget, in steps of 512, and reports 0 when nothing fits', () => {
  const budget = 3 * GB
  const ctx = maxContextFor(2 * GB, 3e9, budget, 32768)
  assert.equal(ctx % 512, 0)
  assert.ok(estimateBytes(2 * GB, 3e9, ctx) <= budget)
  assert.ok(estimateBytes(2 * GB, 3e9, ctx + 512) > budget)
  assert.equal(maxContextFor(3 * GB, 3e9, budget, 32768), 0)
  assert.equal(maxContextFor(0.4 * GB, 0.5e9, 8 * GB, 4096), 4096)
})

test('download planning: done, resume, start, and no room', () => {
  const size = 2e9
  const free = 10e9
  assert.deepEqual(planDownload({ sizeBytes: size, finishedBytes: size, pausedBytes: null, freeBytes: 0 }), { action: 'done' })
  assert.deepEqual(planDownload({ sizeBytes: size, finishedBytes: null, pausedBytes: 5e8, freeBytes: free }), { action: 'resume', fromBytes: 5e8 })
  assert.deepEqual(planDownload({ sizeBytes: size, finishedBytes: 1e9, pausedBytes: null, freeBytes: free }), { action: 'start' })
  assert.deepEqual(planDownload({ sizeBytes: size, finishedBytes: null, pausedBytes: null, freeBytes: size }), {
    action: 'no_space',
    needBytes: size + DISK_RESERVE_BYTES,
    freeBytes: size
  })
  // Resuming needs only the remaining bytes.
  assert.equal(planDownload({ sizeBytes: size, finishedBytes: null, pausedBytes: 1.5e9, freeBytes: 0.5e9 + DISK_RESERVE_BYTES }).action, 'resume')
})

test('formatBytes uses decimal units', () => {
  assert.equal(formatBytes(1_234_000_000, 'en'), '1.2 GB')
  assert.equal(formatBytes(850_000_000, 'en'), '850 MB')
  assert.equal(formatBytes(1_234_000_000, 'de'), '1,2 GB')
})

test('catalog URLs pin the revision and escape the path', () => {
  assert.equal(
    downloadUrl({ repo: 'org/Model-GGUF', file: 'sub dir/model Q4_0.gguf', revision: 'abc123' }),
    'https://huggingface.co/org/Model-GGUF/resolve/abc123/sub%20dir/model%20Q4_0.gguf'
  )
  assert.equal(modelFileName({ id: 'm', file: 'a/b.gguf' }), 'm--b.gguf')
  for (const m of MOBILE_CATALOG) {
    assert.match(m.file, /\.gguf$/i)
    assert.ok(m.sizeBytes > 0 && m.revision.length > 0)
  }
})

test('deltaFrom yields the new tail, or null when earlier text was rewritten', () => {
  assert.equal(deltaFrom('Hal', 'Hallo'), 'lo')
  assert.equal(deltaFrom('', 'x'), 'x')
  assert.equal(deltaFrom('<think>a', 'a'), null)
})

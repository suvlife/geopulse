// 元数据诚实性:上游不可用 + 快照过期时,绝不能把 meta 写成 fresh,
// 也不能覆盖 active.tle;meta 必须与实际快照内容自洽。
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POLICY, analyzeSnapshot, runTleSnapshot } from '../scripts/tle-snapshot.mjs'
import { isSevereFuture } from '../src/hooks/tleStats.js'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords, DEDUP_BODY } from './helpers/tleFixtures.js'

const dirs = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }) })
const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'geopulse-meta-'))
  dirs.push(d)
  return d
}

const silentLog = { info() {}, warn() {}, error() {} }
const noSleep = async () => {}
const res = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => 'text/plain' },
  text: async () => body,
})

const EXPIRED = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 46 * DAY, spreadMs: 6 * HOUR }))
const FRESH = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 90 * 60e3, spreadMs: 2 * HOUR }))

const readMeta = (dir) => JSON.parse(readFileSync(join(dir, 'tle-meta.json'), 'utf8'))

describe('meta 诚实性:上游不可用 + 快照过期', () => {
  it('去重 403 + 过期快照:meta 必须是 expired/degraded,active.tle 字节不变', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), EXPIRED)
    const r = await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => res(403, DEDUP_BODY),
      log: silentLog,
      sleep: noSleep,
    })
    expect(r.exitCode).toBe(0)
    expect(r.wrote).toBe(false)
    expect(readFileSync(join(dir, 'active.tle'), 'utf8')).toBe(EXPIRED)
    const meta = readMeta(dir)
    expect(meta.status).toBe('expired')
    expect(meta.status).not.toBe('fresh')
    expect(meta.degraded).toBe(true)
    expect(meta.source).toBe('last-known-good')
    expect(meta.upstream.outcome).toBe('dedup')
    expect(meta.degradedReasons).toContain('upstream-dedup')
    expect(meta.degradedReasons).toContain('snapshot-expired')
    // meta 必须与实际快照自洽
    const a = analyzeSnapshot(EXPIRED, NOW, POLICY)
    expect(meta.records).toBe(a.kept.length)
    expect(meta.referenceEpochMs).toBe(a.summary.p99Ms)
    expect(meta.ageMs).toBeGreaterThan(40 * DAY)
  })

  it('上游 5xx + 过期快照:同样不得写成 fresh', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), EXPIRED)
    await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => res(503, 'boom'),
      log: silentLog,
      sleep: noSleep,
    })
    const meta = readMeta(dir)
    expect(meta.status).toBe('expired')
    expect(meta.source).toBe('last-known-good')
    expect(meta.upstream.outcome).toBe('http-error')
    expect(readFileSync(join(dir, 'active.tle'), 'utf8')).toBe(EXPIRED)
  })

  it('上游数据被拒(整体未来)+ 过期快照:不覆盖、不写成 fresh', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), EXPIRED)
    const future = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW + 3 * HOUR, spreadMs: HOUR }))
    await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => res(200, future),
      log: silentLog,
      sleep: noSleep,
    })
    const meta = readMeta(dir)
    expect(meta.status).toBe('expired')
    expect(meta.source).toBe('last-known-good')
    expect(meta.degradedReasons).toContain('upstream-future-systemic')
    expect(readFileSync(join(dir, 'active.tle'), 'utf8')).toBe(EXPIRED)
  })
})

describe('meta 不变量', () => {
  it('status=fresh 只可能来自真实新鲜数据(上游 ok 或跳过,且 ageMs ≤ WARN_MS 实时口径)', async () => {
    // a) 真实抓取的新鲜数据
    const dirA = tmpDir()
    await runTleSnapshot({
      now: () => NOW, outDir: dirA, fs: nodeFs,
      fetchImpl: async () => res(200, FRESH), log: silentLog, sleep: noSleep,
    })
    const metaA = readMeta(dirA)
    expect(metaA.status).toBe('fresh')
    expect(['ok', 'skipped']).toContain(metaA.upstream.outcome)
    expect(metaA.ageMs).toBeLessThanOrEqual(POLICY.WARN_MS)
    expect(metaA.source).toBe('celestrak')
    expect(readFileSync(join(dirA, 'active.tle'), 'utf8')).toBe(FRESH)

    // b) 已有新鲜快照 → 跳过下载
    const dirB = tmpDir()
    writeFileSync(join(dirB, 'active.tle'), FRESH)
    await runTleSnapshot({
      now: () => NOW, outDir: dirB, fs: nodeFs,
      fetchImpl: async () => { throw new Error('should not fetch') }, log: silentLog, sleep: noSleep,
    })
    const metaB = readMeta(dirB)
    expect(metaB.status).toBe('fresh')
    expect(metaB.upstream.outcome).toBe('skipped')
    expect(metaB.source).toBe('last-known-good')
  })

  it('6~24 小时的快照:meta 必须是 fresh(实时口径),不得写成 stale', async () => {
    // CI 每 6 小时重建一次:快照年龄在 6h 上下抖动是常态,不能因此把整站标成"非实时"
    const dir = tmpDir()
    const tenHours = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 10 * HOUR, spreadMs: 2 * HOUR }))
    await runTleSnapshot({
      now: () => NOW, outDir: dir, fs: nodeFs,
      fetchImpl: async () => res(200, tenHours), log: silentLog, sleep: noSleep,
    })
    const meta = readMeta(dir)
    expect(meta.status).toBe('fresh')
    expect(meta.degraded).toBe(false)
    expect(meta.ageMs).toBeGreaterThan(POLICY.FRESH_MS)
    expect(meta.ageMs).toBeLessThanOrEqual(POLICY.WARN_MS)
  })

  it('source=celestrak 时 active.tle 必须确实等于上游内容', async () => {
    const dir = tmpDir()
    await runTleSnapshot({
      now: () => NOW, outDir: dir, fs: nodeFs,
      fetchImpl: async () => res(200, FRESH), log: silentLog, sleep: noSleep,
    })
    const meta = readMeta(dir)
    if (meta.source === 'celestrak') {
      expect(readFileSync(join(dir, 'active.tle'), 'utf8')).toBe(FRESH)
    }
    expect(meta.source).toBe('celestrak')
  })

  it('clockSkewMs 只记录"数据超前",数据落后不得记成时钟偏差', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), EXPIRED)
    await runTleSnapshot({
      now: () => NOW, outDir: dir, fs: nodeFs,
      fetchImpl: async () => res(403, DEDUP_BODY), log: silentLog, sleep: noSleep,
    })
    const meta = readMeta(dir)
    expect(meta.clockSkewMs).toBe(0)
    expect(meta.ageMs).toBeGreaterThan(0)
  })

  it('新生成的 meta 必须与 generatedAt 精确自洽(±1ms)', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), EXPIRED)
    await runTleSnapshot({
      now: () => NOW, outDir: dir, fs: nodeFs,
      fetchImpl: async () => res(403, DEDUP_BODY), log: silentLog, sleep: noSleep,
    })
    const meta = readMeta(dir)
    const expected = Date.parse(meta.generatedAt) - meta.referenceEpochMs
    expect(Math.abs(meta.ageMs - expected)).toBeLessThanOrEqual(1)
  })
})

describe('已提交 meta 与实际快照自洽(只读校验)', () => {
  it('public/data/tle-meta.json 必须与 active.tle 内容一致,不得谎报新鲜', () => {
    const text = readFileSync('public/data/active.tle', 'utf8')
    const meta = JSON.parse(readFileSync('public/data/tle-meta.json', 'utf8'))
    const nowMs = Date.parse(meta.generatedAt)
    expect(Number.isFinite(nowMs)).toBe(true)
    const a = analyzeSnapshot(text, nowMs, POLICY)

    expect(meta.schema).toBe(1)
    expect(['celestrak', 'last-known-good']).toContain(meta.source)
    expect(['fresh', 'stale', 'expired']).toContain(meta.status)
    // 记录数与参考纪元必须与实际内容一致
    expect(meta.records).toBe(a.kept.length)
    expect(meta.referenceEpochMs).toBe(a.summary.p99Ms)
    // 状态必须等于按纪元重新计算的分级
    expect(meta.status).toBe(a.classification.status)
    // ageMs 必须与 generatedAt - referenceEpochMs 一致。
    // 已提交的这份 meta 由旧版脚本生成(ageMs 取自抓取开始时刻,generatedAt 取自稍后),
    // 允许 ≤5s 的历史漂移;新生成的 meta 由上面的单元测试锁定在 ±1ms。
    const expectedAge = Date.parse(meta.generatedAt) - meta.referenceEpochMs
    expect(Math.abs(meta.ageMs - expectedAge)).toBeLessThanOrEqual(5000)
    // degraded 必须与原因/状态一致
    expect(meta.degraded).toBe(meta.degradedReasons.length > 0 || meta.status !== 'fresh')
    // fresh 只能来自真实新鲜数据
    if (meta.status === 'fresh') {
      expect(['ok', 'skipped']).toContain(meta.upstream.outcome)
      // fresh = 实时口径(≤ WARN_MS 24h),与前端徽标同一套阈值
      expect(meta.ageMs).toBeLessThanOrEqual(POLICY.WARN_MS)
    }
    // 没有真正回源成功就不可能标成 celestrak
    if (meta.source === 'last-known-good') {
      expect(meta.upstream.outcome).not.toBe('ok')
    }
    // 隔离列表记录已从 active.tle 移除的严重未来记录
    const activeSatnums = new Set(a.records.map((r) => r.satnum))
    for (const q of meta.quarantined) {
      expect(isSevereFuture(q.epochMs, nowMs, POLICY)).toBe(true)
      expect(activeSatnums.has(q.satnum)).toBe(false)
    }
  })
})

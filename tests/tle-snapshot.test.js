// scripts/tle-snapshot.mjs 单元测试:全部注入时钟 / fetch / fs,离线确定性。
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  POLICY,
  parseTleRecords,
  analyzeSnapshot,
  validateSnapshot,
  quarantineText,
  fetchUpstream,
  runTleSnapshot,
} from '../scripts/tle-snapshot.mjs'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords, CXO_OUTLIER, DEDUP_BODY } from './helpers/tleFixtures.js'

const dirs = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }) })

const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'geopulse-snap-'))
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

describe('parseTleRecords:严格校验', () => {
  it('解析 CRLF 文本并保留原始行(用于字节级重建)', () => {
    const text = buildCatalog(bulkRecords({ count: 5, baseMs: NOW - HOUR }))
    const { records, malformed, rawLines } = parseTleRecords(text)
    expect(records).toHaveLength(5)
    expect(malformed).toBe(0)
    expect(rawLines[0].endsWith('\r')).toBe(true)
    expect(records[0].satnum).toMatch(/^\d{5}$/)
    expect(records[0].name).toBe('SAT-0')
    expect(records[0].nameIndex).toBe(records[0].l1Index - 1)
  })

  it('校验和被篡改的行计入 malformed,不产生纪元', () => {
    const lines = buildCatalog(bulkRecords({ count: 1, baseMs: NOW - HOUR })).split('\r\n')
    const l1 = lines[1]
    const tampered = l1.slice(0, 68) + String((Number(l1[68]) + 1) % 10)
    const { records, malformed } = parseTleRecords([lines[0], tampered, lines[2]].join('\r\n'))
    expect(records).toHaveLength(0)
    expect(malformed).toBe(1)
  })

  it('以 "1 " 开头的垃圾行不产生任何纪元', () => {
    const garbage = Array.from({ length: 1200 }, (_, i) => `1 ${i} garbage ${i} 9999999999`).join('\r\n')
    const { records, malformed } = parseTleRecords(garbage)
    expect(records).toHaveLength(0)
    expect(malformed).toBe(1200)
  })

  it('第 1 行后面没有第 2 行 → malformed', () => {
    const { records, malformed } = parseTleRecords(buildCatalog(bulkRecords({ count: 1, baseMs: NOW })).split('\r\n').slice(0, 2).join('\r\n'))
    expect(records).toHaveLength(0)
    expect(malformed).toBe(1)
  })
})

describe('analyzeSnapshot / validateSnapshot', () => {
  const text = (extra = []) => buildCatalog([...bulkRecords({ count: 1200, baseMs: NOW - 2 * HOUR }), ...extra])

  it('单条严重未来记录被隔离,统计量只基于保留记录', () => {
    const a = analyzeSnapshot(text([CXO_OUTLIER]), NOW, POLICY)
    expect(a.records).toHaveLength(1201)
    expect(a.severe).toHaveLength(1)
    expect(a.kept).toHaveLength(1200)
    expect(a.futureRatio).toBeLessThan(POLICY.MAX_FUTURE_RATIO)
    expect(a.classification.status).toBe('fresh')
    expect(validateSnapshot(a, POLICY).ok).toBe(true)
  })

  it('未来记录占比 >1% → too-many-future', () => {
    const extra = Array.from({ length: 30 }, (_, i) => ({ satnum: 90000 + i, name: `B${i}`, epochMs: NOW + (40 + i) * HOUR }))
    const a = analyzeSnapshot(text(extra), NOW, POLICY)
    const v = validateSnapshot(a, POLICY)
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('too-many-future')
  })

  it('主体整体超前 → future-systemic(时钟偏差/上游错乱)', () => {
    const a = analyzeSnapshot(buildCatalog(bulkRecords({ count: 1200, baseMs: NOW + 3 * HOUR, spreadMs: HOUR })), NOW, POLICY)
    const v = validateSnapshot(a, POLICY)
    expect(v.ok).toBe(false)
    expect(v.reason).toBe('future-systemic')
  })

  it('记录数过少 / 损坏行过多 → corrupt', () => {
    expect(validateSnapshot(analyzeSnapshot(buildCatalog(bulkRecords({ count: 10, baseMs: NOW })), NOW, POLICY), POLICY).reason).toBe('corrupt')
    const garbage = Array.from({ length: 1200 }, (_, i) => `1 ${i} x`).join('\n')
    expect(validateSnapshot(analyzeSnapshot(garbage, NOW, POLICY), POLICY).reason).toBe('corrupt')
  })

  it('超过 180 天 → too-old', () => {
    const a = analyzeSnapshot(buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 220 * DAY })), NOW, POLICY)
    expect(validateSnapshot(a, POLICY).reason).toBe('too-old')
  })
})

describe('quarantineText:字节级保留', () => {
  it('只删除离群记录的三行,其余字节完全不变', () => {
    const original = buildCatalog([...bulkRecords({ count: 4, baseMs: NOW - HOUR }), CXO_OUTLIER])
    const a = analyzeSnapshot(original, NOW, POLICY)
    const out = quarantineText(a)
    expect(out).not.toContain('25867')
    expect(out).not.toContain('CXO')
    const rest = original.split('\r\n').filter((l) => !l.includes('25867') && !l.includes('CXO')).join('\r\n')
    expect(out).toBe(rest)
    expect(out.split('\r\n').filter((l) => l.startsWith('1 '))).toHaveLength(4)
  })

  it('没有离群记录时返回 null(不重写文件)', () => {
    const a = analyzeSnapshot(buildCatalog(bulkRecords({ count: 3, baseMs: NOW })), NOW, POLICY)
    expect(quarantineText(a)).toBeNull()
  })
})

describe('fetchUpstream:重试分类', () => {
  const run = (handler, policy = { ...POLICY, MAX_ATTEMPTS: 2 }) =>
    fetchUpstream({ url: 'https://x/y', policy, fetchImpl: handler, sleep: noSleep })

  it('网络错误重试到上限', async () => {
    let n = 0
    const r = await run(async () => { n++; throw new Error('ECONNRESET') })
    expect(n).toBe(2)
    expect(r.outcome).toBe('network-error')
    expect(r.attempts).toBe(2)
  })

  it('超时错误归类为 timeout', async () => {
    const r = await run(async () => { const e = new Error('The operation was aborted'); e.name = 'TimeoutError'; throw e })
    expect(r.outcome).toBe('timeout')
  })

  it('5xx / 429 重试,4xx 不重试', async () => {
    let n5 = 0
    const r5 = await run(async () => { n5++; return res(503, 'x') })
    expect(n5).toBe(2)
    expect(r5.outcome).toBe('http-error')

    let n4 = 0
    const r4 = await run(async () => { n4++; return res(404, 'x') })
    expect(n4).toBe(1)
    expect(r4.outcome).toBe('http-error')
  })

  it('去重 403 立即返回且不重试', async () => {
    let n = 0
    const r = await run(async () => { n++; return res(403, DEDUP_BODY) })
    expect(n).toBe(1)
    expect(r.outcome).toBe('dedup')
  })

  it('成功时返回文本', async () => {
    const r = await run(async () => res(200, 'ok-body'))
    expect(r.ok).toBe(true)
    expect(r.text).toBe('ok-body')
  })
})

describe('runTleSnapshot:注入 fs 的落盘行为', () => {
  const healthy = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - HOUR }))

  it('原子写:rename 失败时不留下半截文件,且不破坏旧快照', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), healthy)
    const failing = {
      ...nodeFs,
      renameSync: () => { throw new Error('EXDEV') },
    }
    await expect(runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: failing,
      fetchImpl: async () => res(200, buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 10 * 60e3 }))),
      log: silentLog,
      sleep: noSleep,
    })).rejects.toThrow('EXDEV')
    expect(readFileSync(join(dir, 'active.tle'), 'utf8')).toBe(healthy)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('写入临时文件后再 rename(不直接覆盖目标)', async () => {
    const dir = tmpDir()
    const calls = []
    const spy = {
      ...nodeFs,
      writeFileSync: (p, data) => { calls.push(['write', p]); nodeFs.writeFileSync(p, data) },
      renameSync: (a, b) => { calls.push(['rename', a, b]); nodeFs.renameSync(a, b) },
    }
    const r = await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: spy,
      fetchImpl: async () => res(200, healthy),
      log: silentLog,
      sleep: noSleep,
    })
    expect(r.exitCode).toBe(0)
    expect(r.outcome).toBe('written')
    const renames = calls.filter((c) => c[0] === 'rename')
    expect(renames.length).toBeGreaterThanOrEqual(1)
    expect(renames[0][1].endsWith('.tmp')).toBe(true)
    expect(existsSync(join(dir, 'tle-meta.json'))).toBe(true)
  })

  it('已有新鲜快照时跳过下载(force 可强制重抓)', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'active.tle'), healthy)
    let calls = 0
    const r = await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => { calls++; return res(200, healthy) },
      log: silentLog,
      sleep: noSleep,
    })
    expect(r.outcome).toBe('skipped-fresh')
    expect(calls).toBe(0)
    expect(r.meta.source).toBe('last-known-good')
    expect(r.meta.degraded).toBe(false)

    const forced = await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => { calls++; return res(200, healthy) },
      log: silentLog,
      sleep: noSleep,
      force: true,
    })
    expect(forced.outcome).toBe('written')
    expect(calls).toBe(1)
  })

  it('元数据如实记录隔离记录与上游尝试次数', async () => {
    const dir = tmpDir()
    const r = await runTleSnapshot({
      now: () => NOW,
      outDir: dir,
      fs: nodeFs,
      fetchImpl: async () => res(200, buildCatalog([...bulkRecords({ count: 1200, baseMs: NOW - HOUR }), CXO_OUTLIER])),
      log: silentLog,
      sleep: noSleep,
    })
    expect(r.exitCode).toBe(0)
    const meta = JSON.parse(readFileSync(join(dir, 'tle-meta.json'), 'utf8'))
    expect(meta.quarantined).toHaveLength(1)
    expect(meta.quarantined[0].satnum).toBe('25867')
    expect(meta.records).toBe(1200)
    expect(meta.upstream.outcome).toBe('ok')
    expect(meta.upstream.attempts).toBe(1)
    expect(meta.degradedReasons).toContain('future-outliers-quarantined')
    expect(readFileSync(join(dir, 'active.tle'), 'utf8')).not.toContain('25867')
  })
})

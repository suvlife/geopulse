// 脚本级回归:在临时目录里真实执行 scripts/fetch-tle.mjs,
// 用 fetch 桩 + 固定时钟复现 GitHub Actions prebuild 的失败场景。
// 不触碰仓库内的 public/data,也不访问外部网络。
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NOW, HOUR, DAY, buildCatalog, bulkRecords, catalogWithOutlier, CXO_OUTLIER, DEDUP_BODY } from './helpers/tleFixtures.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const stubPath = fileURLToPath(new URL('./helpers/fetchStub.mjs', import.meta.url))
const ACTIVE = 'gp.php?GROUP=active'
const SATCAT = 'satcat.csv'

const dirs = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true })
})

function runScript({ routes, now = NOW, seed = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'geopulse-tle-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'public', 'data'), { recursive: true })
  for (const f of ['fetch-tle.mjs', 'tle-snapshot.mjs']) {
    const src = join(repoRoot, 'scripts', f)
    if (existsSync(src)) copyFileSync(src, join(dir, 'scripts', f))
  }
  // tle-snapshot.mjs 复用 src/hooks/tleStats.js 的判定,需要保持相对路径
  const statsSrc = join(repoRoot, 'src', 'hooks', 'tleStats.js')
  if (existsSync(statsSrc)) {
    mkdirSync(join(dir, 'src', 'hooks'), { recursive: true })
    copyFileSync(statsSrc, join(dir, 'src', 'hooks', 'tleStats.js'))
  }
  // satcat 走"文件仍新鲜则跳过"分支,避免干扰 TLE 的退出码
  writeFileSync(join(dir, 'public', 'data', 'satcat.csv'), 'OBJECT_NAME,NORAD_CAT_ID\nISS,25544\n')
  for (const [rel, content] of Object.entries(seed)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  const stubCfg = join(dir, 'stub.json')
  writeFileSync(stubCfg, JSON.stringify({ now, routes }))
  const logPath = join(dir, 'fetch.log')
  writeFileSync(logPath, '')
  const res = spawnSync(
    process.execPath,
    ['--import', stubPath, join(dir, 'scripts', 'fetch-tle.mjs')],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GEOPULSE_FETCH_STUB: stubCfg, GEOPULSE_FETCH_LOG: logPath, CI: '' },
    },
  )
  const log = readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  return {
    dir,
    status: res.status,
    out: `${res.stdout || ''}${res.stderr || ''}`,
    log,
    activeCalls: log.filter((u) => u.includes(ACTIVE)).length,
    read: (rel) => readFileSync(join(dir, rel), 'utf8'),
    exists: (rel) => existsSync(join(dir, rel)),
    meta: () => JSON.parse(readFileSync(join(dir, 'public', 'data', 'tle-meta.json'), 'utf8')),
  }
}

const okRoute = (body) => ({ match: ACTIVE, status: 200, body })
const dedupRoute = () => ({ match: ACTIVE, status: 403, body: DEDUP_BODY })
const satcatRoute = { match: SATCAT, status: 403, body: 'nope' }

describe('fetch-tle.mjs 回归:未来纪元离群记录', () => {
  it('单条未来纪元离群记录(CXO/25867)不得让整份快照被拒', () => {
    const r = runScript({
      routes: [okRoute(catalogWithOutlier({ count: 1200 })), satcatRoute],
    })
    // 修复前:exit 1 + "TLE 纪元位于未来"
    expect(r.out).not.toContain('纪元位于未来')
    expect(r.status).toBe(0)

    const written = r.read('public/data/active.tle')
    // 离群记录必须被剔除,而不是静默保留
    expect(written).not.toContain(' 25867')
    expect(written).toContain('SAT-0')
    // 其余字节必须原样保留(CRLF、行宽、顺序)
    expect(written.split('\r\n').filter((l) => l.startsWith('1 ')).length).toBe(1200)

    const meta = r.meta()
    expect(meta.status).toBe('fresh')
    expect(meta.records).toBe(1200)
    expect(meta.degraded).toBe(true)
    expect(meta.degradedReasons).toContain('future-outliers-quarantined')
    expect(meta.quarantined).toHaveLength(1)
    expect(meta.quarantined[0].satnum).toBe('25867')
    expect(meta.quarantined[0].name).toBe('CXO')
    expect(meta.quarantined[0].aheadMs).toBeGreaterThan(24 * HOUR)
  })

  it('未来离群比例过高(>1%)视为上游数据损坏,整份拒绝且不落盘', () => {
    const records = bulkRecords({ count: 1200, baseMs: NOW - 2 * HOUR })
    for (let i = 0; i < 30; i++) {
      records.push({ satnum: 90000 + i, name: `BOGUS-${i}`, epochMs: NOW + (40 + i) * HOUR })
    }
    const r = runScript({ routes: [okRoute(buildCatalog(records)), satcatRoute] })
    expect(r.status).toBe(1)
    expect(r.exists('public/data/active.tle')).toBe(false)
    expect(r.out).toContain('upstream-too-many-future')
  })

  it('主体纪元整体位于未来(时钟偏差/上游错乱)必须拒绝,不能静默接受', () => {
    const future = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW + 3 * HOUR, spreadMs: HOUR }))
    const r = runScript({ routes: [okRoute(future), satcatRoute] })
    expect(r.status).toBe(1)
    expect(r.exists('public/data/active.tle')).toBe(false)
    expect(r.out).toContain('upstream-future-systemic')
  })

  it('已有良好快照时,上游未来数据不得覆盖它,只标记降级', () => {
    // 已有快照必须"不新鲜"才会去抓上游(新鲜时正确行为是直接跳过)
    const good = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 2 * DAY }))
    const future = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW + 3 * HOUR, spreadMs: HOUR }))
    const r = runScript({
      routes: [okRoute(future), satcatRoute],
      seed: { 'public/data/active.tle': good },
    })
    expect(r.status).toBe(0)
    expect(r.read('public/data/active.tle')).toBe(good)
    const meta = r.meta()
    expect(meta.source).toBe('last-known-good')
    expect(meta.degraded).toBe(true)
    expect(meta.degradedReasons).toContain('upstream-future-systemic')
  })
})

describe('fetch-tle.mjs 回归:过期快照与上游去重', () => {
  it('CelesTrak 去重 403 + 本地快照过期 → 不阻塞构建,但元数据必须诚实标注', () => {
    const old = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 46 * DAY, spreadMs: 6 * HOUR }))
    const r = runScript({
      routes: [dedupRoute(), satcatRoute],
      seed: { 'public/data/active.tle': old },
    })
    // 修复前:exit 1("CelesTrak 403 且本地快照已过期"),整站无法部署
    expect(r.status).toBe(0)
    expect(r.read('public/data/active.tle')).toBe(old) // 字节不变
    const meta = r.meta()
    expect(meta.source).toBe('last-known-good')
    expect(meta.status).toBe('expired')
    expect(meta.degraded).toBe(true)
    expect(meta.degradedReasons).toContain('upstream-dedup')
    expect(meta.degradedReasons).toContain('snapshot-expired')
    expect(meta.ageMs).toBeGreaterThan(40 * DAY)
    // 绝不把过期快照标成实时
    expect(meta.status).not.toBe('fresh')
  })

  it('去重 403 不做无谓重试;网络错误有限重试(2 次)', () => {
    const old = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 2 * DAY }))
    const dedup = runScript({ routes: [dedupRoute(), satcatRoute], seed: { 'public/data/active.tle': old } })
    expect(dedup.activeCalls).toBe(1)

    const net = runScript({
      routes: [{ match: ACTIVE, error: 'fetch failed' }, satcatRoute],
      seed: { 'public/data/active.tle': old },
    })
    expect(net.activeCalls).toBe(2)
    expect(net.status).toBe(0)
    expect(net.meta().degradedReasons).toContain('upstream-network-error')
  })

  it('快照严重过旧(>180 天)且上游不可用 → 拒绝构建,不发布无意义的星历', () => {
    const ancient = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 220 * DAY }))
    const r = runScript({
      routes: [{ match: ACTIVE, status: 500, body: 'boom' }, satcatRoute],
      seed: { 'public/data/active.tle': ancient },
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('snapshot-too-old')
  })

  it('无快照 + 上游失败 → 退出码 1', () => {
    const r = runScript({ routes: [{ match: ACTIVE, status: 500, body: 'boom' }, satcatRoute] })
    expect(r.status).toBe(1)
    expect(r.exists('public/data/active.tle')).toBe(false)
  })

  it('本地快照的新鲜度判断不得被单条未来离群记录欺骗(必须仍然去抓)', () => {
    const staleWithOutlier = buildCatalog([
      ...bulkRecords({ count: 1200, baseMs: NOW - 40 * DAY, spreadMs: 6 * HOUR }),
      CXO_OUTLIER,
    ])
    const r = runScript({
      routes: [okRoute(buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 1 * HOUR }))), satcatRoute],
      seed: { 'public/data/active.tle': staleWithOutlier },
    })
    // 修复前:max 纪元在未来 → existingAge 为负 → "仍新鲜,跳过",永远不刷新
    expect(r.activeCalls).toBe(1)
    expect(r.status).toBe(0)
    const meta = r.meta()
    expect(meta.source).toBe('celestrak')
    expect(meta.status).toBe('fresh')
  })
})

describe('fetch-tle.mjs 回归:格式与校验', () => {
  it('记录数过少 → 拒绝写入', () => {
    const small = buildCatalog(bulkRecords({ count: 10, baseMs: NOW - HOUR }))
    const r = runScript({ routes: [okRoute(small), satcatRoute] })
    expect(r.status).toBe(1)
    expect(r.exists('public/data/active.tle')).toBe(false)
    expect(r.out).toContain('upstream-corrupt')
  })

  it('列宽/校验和损坏的"1 "行不得产生纪元,更不得写入', () => {
    const garbage = Array.from({ length: 1200 }, (_, i) => `1 ${i} garbage ${i} 9999999999`).join('\r\n') + '\r\n'
    const r = runScript({ routes: [okRoute(garbage), satcatRoute] })
    expect(r.status).toBe(1)
    expect(r.exists('public/data/active.tle')).toBe(false)
    expect(r.out).toContain('upstream-corrupt')
  })

  it('健康快照正常落盘并写出可校验的元数据', () => {
    const body = buildCatalog(bulkRecords({ count: 1200, baseMs: NOW - 90 * 60e3, spreadMs: 2 * HOUR }))
    const r = runScript({ routes: [okRoute(body), satcatRoute] })
    expect(r.status).toBe(0)
    expect(r.read('public/data/active.tle')).toBe(body)
    const meta = r.meta()
    expect(meta.schema).toBe(1)
    expect(meta.source).toBe('celestrak')
    expect(meta.status).toBe('fresh')
    expect(meta.degraded).toBe(false)
    expect(meta.records).toBe(1200)
    expect(meta.quarantined).toEqual([])
    expect(meta.upstream.outcome).toBe('ok')
    expect(meta.upstream.attempts).toBe(1)
    // 参考纪元用 p99(稳健),不得等于 max 之外的单点离群值
    expect(meta.referenceEpochMs).toBe(meta.epoch.p99Ms)
    expect(meta.referenceEpochMs).toBeLessThanOrEqual(meta.epoch.maxMs)
  })
})

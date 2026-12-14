// 超时预算契约:前端等待上限必须覆盖 Worker 的最坏合法时延
// (主源超时×尝试 + 重试间隔,再加上 /tle 备用源的预算),
// 否则前端会在 Worker 仍在合法重试时提前 abort,把"上游变慢"误判成 worker-failed。
import { describe, it, expect } from 'vitest'
import { UPSTREAM, TLE_FALLBACK_PLAN, SATCAT_FALLBACK_PLAN, tleWorstCaseMs, satcatWorstCaseMs, upstreamWorstCaseMs } from '../worker/worker.js'
import { TLE_POLICY, workerUpstreamBudgetMs } from '../src/hooks/tleStats.js'
import { createTleLoader } from '../src/hooks/tleLoader.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { NOW, HOUR, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

const worstCase = (plan) => plan.timeoutMs * plan.attempts + plan.retryDelayMs * (plan.attempts - 1)

describe('Worker / 前端 超时预算契约', () => {
  it('/tle:前端等待上限 > Worker 最坏时延,且有界(不得无限等待)', () => {
    const plan = UPSTREAM['/tle']
    const worst = tleWorstCaseMs()
    expect(worst).toBe(75500) // 主源 30000 × 2 + 500,备用源 15000 × 1
    expect(worst).toBe(worstCase(plan) + worstCase(TLE_FALLBACK_PLAN))
    expect(TLE_POLICY.WORKER_TIMEOUT_MS).toBeGreaterThan(worst)
    // 余量有界:最多再等 30s,避免前端无限等待
    expect(TLE_POLICY.WORKER_TIMEOUT_MS).toBeLessThanOrEqual(worst + 30000)
    expect(TLE_POLICY.WORKER_TIMEOUT_MS).toBe(workerUpstreamBudgetMs(TLE_POLICY) + TLE_POLICY.WORKER_OVERHEAD_MS)
  })

  it('/tle:前端镜像的上游计划常量必须与 worker/worker.js 完全一致', () => {
    const plan = UPSTREAM['/tle']
    expect(TLE_POLICY.WORKER_UPSTREAM_TIMEOUT_MS).toBe(plan.timeoutMs)
    expect(TLE_POLICY.WORKER_UPSTREAM_ATTEMPTS).toBe(plan.attempts)
    expect(TLE_POLICY.WORKER_UPSTREAM_RETRY_DELAY_MS).toBe(plan.retryDelayMs)
    expect(TLE_POLICY.WORKER_FALLBACK_TIMEOUT_MS).toBe(TLE_FALLBACK_PLAN.timeoutMs)
    expect(TLE_POLICY.WORKER_FALLBACK_ATTEMPTS).toBe(TLE_FALLBACK_PLAN.attempts)
    expect(TLE_POLICY.WORKER_FALLBACK_RETRY_DELAY_MS).toBe(TLE_FALLBACK_PLAN.retryDelayMs)
    // 备用源必须比主源"便宜"得多,否则会把整条链路的最坏时延拖到不可接受
    expect(upstreamWorstCaseMs(TLE_FALLBACK_PLAN)).toBeLessThan(upstreamWorstCaseMs(plan))
    expect(TLE_FALLBACK_PLAN.attempts).toBe(1)
  })

  it('/satcat:同样必须覆盖 Worker 最坏时延(主源 + 快照兜底)', () => {
    const plan = UPSTREAM['/satcat']
    const worst = satcatWorstCaseMs()
    // 主源 30000 × 2 + 500,快照兜底 12000 × 1 = 72500
    expect(worst).toBe(72500)
    expect(worst).toBe(worstCase(plan) + worstCase(SATCAT_FALLBACK_PLAN))
    expect(TLE_POLICY.SATCAT_TIMEOUT_MS).toBeGreaterThan(satcatWorstCaseMs())
    expect(TLE_POLICY.SATCAT_TIMEOUT_MS).toBeLessThanOrEqual(worst + 30000)
    expect(TLE_POLICY.SATCAT_TIMEOUT_MS).toBe(TLE_POLICY.WORKER_TIMEOUT_MS)
  })

  it('本地快照与元数据超时不受影响(仍为 30s / 8s)', () => {
    expect(TLE_POLICY.LOCAL_TIMEOUT_MS).toBe(30000)
    expect(TLE_POLICY.META_TIMEOUT_MS).toBe(8000)
  })

  it('loader 实际把该上限传给 Worker 请求(不会提前 abort)', async () => {
    const calls = []
    const text = buildCatalog(bulkRecords({ count: 40, baseMs: NOW - 30 * 60e3 }))
    const loader = createTleLoader({
      fetchText: async (url, opts) => {
        calls.push({ url, timeoutMs: opts?.timeoutMs })
        if (url === '/data/active.tle') return { text: buildCatalog(bulkRecords({ count: 40, baseMs: NOW - 3 * 24 * HOUR })), status: 200 }
        if (url === 'https://api/tle') return { text, status: 200, headers: { get: () => null } }
        throw new Error('404')
      },
      parse: (t, o) => parseTLE(t, o),
      now: () => NOW,
      policy: TLE_POLICY,
      minRecords: 10,
      urls: { local: '/data/active.tle', worker: 'https://api/tle', meta: '/data/tle-meta.json' },
    })
    const r = await loader.load()
    expect(r.source).toBe('worker')
    const workerCall = calls.find((c) => c.url === 'https://api/tle')
    expect(workerCall.timeoutMs).toBe(TLE_POLICY.WORKER_TIMEOUT_MS)
    // 必须覆盖"主源 + 备用源"的整条链路,而不是只覆盖主源
    expect(workerCall.timeoutMs).toBeGreaterThan(tleWorstCaseMs())
  })
})

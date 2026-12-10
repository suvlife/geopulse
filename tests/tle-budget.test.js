// 超时预算契约:前端等待上限必须覆盖 Worker 的最坏合法时延(超时×尝试 + 重试间隔),
// 否则前端会在 Worker 仍在合法重试时提前 abort,把"上游变慢"误判成 worker-failed。
import { describe, it, expect } from 'vitest'
import { UPSTREAM } from '../worker/worker.js'
import { TLE_POLICY, workerUpstreamBudgetMs } from '../src/hooks/tleStats.js'
import { createTleLoader } from '../src/hooks/tleLoader.js'
import { parseTLE } from '../src/hooks/useSatellites.js'
import { NOW, HOUR, buildCatalog, bulkRecords } from './helpers/tleFixtures.js'

const worstCase = (plan) => plan.timeoutMs * plan.attempts + plan.retryDelayMs * (plan.attempts - 1)

describe('Worker / 前端 超时预算契约', () => {
  it('/tle:前端等待上限 > Worker 最坏时延,且有界(不得无限等待)', () => {
    const plan = UPSTREAM['/tle']
    const worst = worstCase(plan)
    expect(worst).toBe(60500) // 30000 × 2 + 500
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
  })

  it('/satcat:同样必须覆盖 Worker 最坏时延', () => {
    const plan = UPSTREAM['/satcat']
    const worst = worstCase(plan)
    expect(TLE_POLICY.SATCAT_TIMEOUT_MS).toBeGreaterThan(worst)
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
    expect(workerCall.timeoutMs).toBeGreaterThan(worstCase(UPSTREAM['/tle']))
  })
})

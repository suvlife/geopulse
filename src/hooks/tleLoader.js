// TLE 加载协调器(框架无关,可离线确定性测试):
//   - 并发合并:同一时刻只跑一轮;in-flight 期间的 force 只追加一轮
//   - 卸载中止:dispose() 后不再发起请求,in-flight 请求被 abort 且结果丢弃
//   - 来源选择:本地快照优先,本地不新鲜才回源 Worker,取参考纪元更新的一份
//   - 降级归因:区分"数据本身不新鲜/被隔离/时钟偏差"与"某个来源失败"
//   - 元数据:可选、严格校验、与实际记录数交叉核对,不一致即丢弃
import { TLE_POLICY, classifyTle, parseTleMeta } from './tleStats.js'

// 轮询判定:页面隐藏时不轮询;距上次成功加载超过刷新窗口才轮询
export function shouldPoll({ lastFetch, now, hidden, policy = TLE_POLICY }) {
  if (hidden) return false
  if (!lastFetch) return true
  return now - lastFetch >= policy.REFRESH_MS
}

const abortedResult = () => ({
  ok: false,
  aborted: true,
  fromCache: false,
  source: null,
  status: 'aborted',
  stale: false,
  recs: [],
  text: null,
  referenceEpochMs: 0,
  ageMs: Infinity,
  clockSkewMs: 0,
  dropped: [],
  meta: null,
  degraded: false,
  degradedReasons: [],
  sourceNotes: [],
  error: null,
})

const errorResult = (error, notes) => ({
  ok: false,
  aborted: false,
  fromCache: false,
  source: null,
  status: 'error',
  stale: false,
  recs: [],
  text: null,
  referenceEpochMs: 0,
  ageMs: Infinity,
  clockSkewMs: 0,
  dropped: [],
  meta: null,
  degraded: true,
  degradedReasons: [],
  sourceNotes: notes,
  error,
})

// 只有"数据可信度/可刷新性"问题才算降级;单纯"数据旧"由 stale/status 表达,
// 否则前端状态机(DEGRADED 优先于 SNAPSHOT)会永远盖掉"历史快照"态。
const DEGRADING_REASONS = new Set([
  'clock-skew',
  'future-reference',
  'future-outliers-quarantined',
  'meta-invalid',
  'meta-mismatch',
  'worker-failed',
  'worker-unavailable',
])

export function createTleLoader({
  fetchText,
  parse,
  now = Date.now,
  policy = TLE_POLICY,
  urls,
  minRecords = 1000,
}) {
  let inflight = null
  let followUp = null
  let disposed = false
  let controller = null
  let last = null
  let lastFetch = 0
  let runs = 0

  const stats = () => ({ runs, lastFetch })

  async function fetchSource(url, timeoutMs) {
    const res = await fetchText(url, { timeoutMs, signal: controller?.signal })
    const text = typeof res === 'string' ? res : res.text
    const parsed = parse(text, { now: now(), policy })
    if (!parsed || parsed.recs.length < minRecords) {
      return { url, ok: false, reason: 'too-few-records', parsed }
    }
    return { url, ok: true, text, parsed }
  }

  const evaluate = (source) => {
    const cls = classifyTle({ summary: source.parsed.summary, now: now(), policy })
    return { ...source, cls, usable: source.ok && cls.usable }
  }

  async function run() {
    runs++
    controller = new AbortController()
    const notes = []
    const isAborted = () => disposed || controller.signal.aborted

    try {
      // 1) 本地快照
      let local = null
      try {
        local = evaluate(await fetchSource(urls.local, policy.LOCAL_TIMEOUT_MS))
        if (!local.usable) notes.push('local-unavailable')
      } catch {
        if (isAborted()) return abortedResult()
        notes.push('local-unavailable')
        local = null
      }
      if (isAborted()) return abortedResult()

      let best = local && local.usable ? local : null
      const localFresh = Boolean(best && best.cls.status === 'fresh')

      // 2) 本地不新鲜才回源 Worker;取参考纪元更新的一份(更旧的数据不得冒充实时)
      if (!localFresh) {
        let worker = null
        try {
          worker = evaluate(await fetchSource(urls.worker, policy.WORKER_TIMEOUT_MS))
          if (!worker.usable) notes.push('worker-unavailable')
        } catch {
          if (isAborted()) return abortedResult()
          notes.push('worker-failed')
          worker = null
        }
        if (isAborted()) return abortedResult()
        if (worker && worker.usable) {
          if (!best || worker.parsed.epochRef > best.parsed.epochRef) {
            if (best) notes.push('local-snapshot-stale')
            best = worker
          } else {
            notes.push('worker-older-than-local')
          }
        }
      } else {
        notes.push('worker-not-needed')
      }

      if (!best) {
        return errorResult('TLE 不可用(本地快照缺失且 Worker 代理失败)', notes)
      }

      // 3) 元数据(可选):严格校验 + 与实际记录数交叉核对
      const reasons = []
      let meta = null
      try {
        const res = await fetchText(urls.meta, { timeoutMs: policy.META_TIMEOUT_MS, signal: controller?.signal })
        const raw = typeof res === 'string' ? res : res.text
        meta = parseTleMeta(raw)
        if (!meta) {
          reasons.push('meta-invalid')
        } else {
          const n = best.parsed.recs.length
          const tolerance = Math.max(5, Math.ceil(n * 0.05))
          if (Math.abs(meta.records - n) > tolerance) {
            meta = null
            reasons.push('meta-mismatch')
          }
        }
      } catch {
        if (isAborted()) return abortedResult()
        reasons.push('no-meta')
      }
      if (isAborted()) return abortedResult()

      const cls = best.cls
      const degradedReasons = [...cls.reasons, ...reasons]
      if (best.parsed.dropped?.length) degradedReasons.push('future-outliers-quarantined')
      const degraded = degradedReasons.some((r) => DEGRADING_REASONS.has(r))
        || notes.some((n) => DEGRADING_REASONS.has(n))

      return {
        ok: true,
        aborted: false,
        fromCache: false,
        source: best.url === urls.local ? 'local' : 'worker',
        status: best.parsed.recs.length ? cls.status : 'empty',
        stale: cls.status === 'stale' || cls.status === 'expired',
        recs: best.parsed.recs,
        text: best.text,
        referenceEpochMs: cls.referenceEpochMs,
        ageMs: cls.ageMs,
        // 只有"数据比本机时钟超前"才是时钟偏差;数据落后属于陈旧,由 stale 表达
        clockSkewMs: Math.max(0, cls.clockSkewMs),
        dropped: best.parsed.dropped || [],
        meta,
        degraded,
        degradedReasons,
        sourceNotes: notes,
        error: null,
      }
    } catch (e) {
      if (disposed) return abortedResult()
      return errorResult(String(e?.message || e), notes)
    }
  }

  function start() {
    const p = run().then((r) => {
      if (r.ok && !r.aborted) {
        last = r
        lastFetch = now()
      }
      return r
    })
    inflight = p
    const clear = () => { if (inflight === p) inflight = null }
    p.then(clear, clear)
    return p
  }

  async function load({ force = false } = {}) {
    if (disposed) return abortedResult()
    if (inflight) {
      if (!force) return inflight
      // in-flight 期间的强制刷新:等当前轮结束后再跑一轮,且只追加一轮
      if (!followUp) {
        followUp = inflight
          .then(() => {
            followUp = null
            return disposed ? abortedResult() : start()
          })
          .catch((e) => {
            followUp = null
            throw e
          })
      }
      return followUp
    }
    if (!force && last && now() - lastFetch < policy.REFRESH_MS) return { ...last, fromCache: true }
    return start()
  }

  function dispose() {
    disposed = true
    try { controller?.abort() } catch { /* ignore */ }
  }

  return { load, dispose, stats }
}

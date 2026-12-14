// TLE 加载协调器(框架无关,可离线确定性测试):
//   - 并发合并:同一时刻只跑一轮;in-flight 期间的 force 只追加一轮
//   - 卸载中止:dispose() 后不再发起请求,in-flight 请求被 abort 且结果丢弃
//   - 来源选择:本地快照优先,本地不新鲜才回源 Worker,取参考纪元更新的一份
//   - 降级归因:区分"数据本身不新鲜/被隔离/时钟偏差"与"某个来源失败"
//   - 元数据:可选、严格校验、与实际记录数交叉核对,不一致即丢弃
import { TLE_POLICY, classifyTle, parseTleMeta } from './tleStats.js'
import { readWorkerHeaders, NO_STORE } from '../utils/responseHeaders.js'

// 轮询判定:页面隐藏时不轮询;距上次成功加载超过刷新窗口才轮询
export function shouldPoll({ lastFetch, now, hidden, policy = TLE_POLICY }) {
  if (hidden) return false
  if (!lastFetch) return true
  return now - lastFetch >= policy.REFRESH_MS
}

// 加载轮次追踪:并发/排队中的轮次必须都结束,UI 才能退出 loading/refreshing。
// 之前"每一轮结束就 setRefreshing(false)"会让 force 排队的那一轮被提前清零。
export function createLoadTracker() {
  let pending = 0
  return {
    begin() { pending += 1; return pending },
    end() { pending = Math.max(0, pending - 1); return pending },
    get pending() { return pending },
    flags({ hasData }) {
      return { loading: pending > 0 && !hasData, refreshing: pending > 0 && hasData }
    },
  }
}

// 只有真正带来新数据的结果才需要重新应用:
// 缓存命中(fromCache)重新应用会重置 SGP4 推算帧,造成画面跳变与无谓状态抖动。
export function shouldApplyResult(r) {
  return Boolean(r && r.ok && !r.aborted && !r.fromCache)
}

// 是否同一份数据:来源 / 参考纪元 / 记录数都一致才算。
// 用途:渐进呈现下本地部分结果已经渲染,最终结果若仍是同一份数据,
// 只允许更新状态元信息(降级原因、来源备注…),不得重新应用数据 ——
// 重新应用会重置 SGP4 推算帧,造成画面跳变。
export function isSameDataset(a, b) {
  if (!a || !b) return false
  if (a.source !== b.source) return false
  if (a.referenceEpochMs !== b.referenceEpochMs) return false
  const na = Array.isArray(a.recs) ? a.recs.length : 0
  const nb = Array.isArray(b.recs) ? b.recs.length : 0
  return na === nb
}

// Worker 用 JSON body 的 code / 响应头 X-Upstream-Error 区分失败原因
const UPSTREAM_ERROR_NOTES = {
  UPSTREAM_TIMEOUT: 'worker-upstream-timeout',
  UPSTREAM_NETWORK: 'worker-upstream-network',
  UPSTREAM_HTTP: 'worker-upstream-http',
  UPSTREAM_BAD_BODY: 'worker-upstream-bad-body',
  UPSTREAM_DEDUP: 'worker-upstream-dedup',
}

// 读取 Worker 响应头契约：解析统一交给 utils/responseHeaders.js（A-38 单一来源），
// 这里只保留 TLE 需要的字段名映射。
const readWorkerSignals = (res) => readWorkerHeaders(res?.headers)

const abortedResult = () => ({
  ok: false,
  aborted: true,
  fromCache: false,
  partial: false,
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
  workerCache: null,
  workerStaleAgeMs: null,
  retryAfterS: null,
  error: null,
})

const errorResult = (error, notes, retryAfterS = null) => ({
  ok: false,
  aborted: false,
  fromCache: false,
  partial: false,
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
  workerCache: null,
  workerStaleAgeMs: null,
  retryAfterS,
  error,
})

// 只有"数据本身"的问题才算降级;来源刷新失败只是提示性备注。
//
// 线上教训:早期版本把"来源失败类"(worker-failed / worker-upstream-*)与"数据类"
// 混在一个集合里,任一命中即整模块 degraded —— 于是 CelesTrak 对 CF 出口 IP 长期 522
// 时,每个访客都会看到「数据可信度降级(非实时)」,而本地快照其实在 24 小时口径内完全可用。
// 现在:
//   - 数据类(时钟偏差 / 参考纪元在未来 / 快照过期 / 快照过旧 / 元数据不符)→ 降级;
//   - 来源类(Worker 失败、stale 副本、上游超时/5xx、离群记录隔离)→ 只作为来源备注,
//     是否"非实时"一律由数据年龄(≤24h 实时 / >24h 非实时 / >7d 已过期)决定。
// 导出给交互层消费:UI 的降级判定必须与这里完全一致,不能各自维护一份名单。
export const DEGRADING_REASONS = new Set([
  'clock-skew',
  'future-reference',
  'meta-invalid',
  'meta-mismatch',
  'snapshot-expired',
  'snapshot-too-old',
])

// 来源类原因码:只进来源备注,绝不触发整模块降级(每一条都必须有中文文案,
// 否则交互层会把"看不懂的码"当成降级)。
export const SOURCE_NOTE_REASONS = new Set([
  'future-outliers-quarantined',
  'worker-failed',
  'worker-unavailable',
  'worker-stale-copy',
  'worker-backoff',
  'worker-source-snapshot',
  'worker-source-alt',
  'worker-upstream-timeout',
  'worker-upstream-network',
  'worker-upstream-http',
  'worker-upstream-bad-body',
  'worker-upstream-dedup',
  'worker-cache-hit',
  'worker-not-needed',
  'worker-older-than-local',
  'local-unavailable',
  'local-snapshot-stale',
  'no-meta',
  'too-few-records',
])

export function createTleLoader({
  fetchText,
  parse,
  now = Date.now,
  policy = TLE_POLICY,
  urls,
  minRecords = 1000,
  // 可选:{ get(), set(value) },用于把"Worker 刷新失败"的退避状态跨页面持久化。
  // 不传则只在本次会话内退避(仍然能挡住同一页面里的重复重试)。
  storage = null,
}) {
  let inflight = null
  let inflightCbs = null
  let followUp = null
  let followUpCbs = null
  let disposed = false
  let controller = null
  let last = null
  let lastFetch = 0
  let runs = 0
  // 上一次已解析的本地快照:force 时直接复用内存里的这份(不再发本地请求),
  // 把网络请求留给 Worker(force 的真正目的),也避免每点一次 ⟳ 重复读一遍 9MB 文件。
  let lastLocalSource = null
  // 上一轮已交付的最佳来源(可能是 Worker)。刷新失败时不得退回比它更旧的本地快照。
  let lastBestSource = null

  // Worker 失败退避:失败后的一段时间内不再自动重试(用户点 ⟳ 强制重试不受限)。
  let backoff = { at: 0, fails: 0, retryAfterS: null }
  try {
    const raw = storage?.get?.()
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (v && Number.isFinite(v.at) && Number.isFinite(v.fails) && v.fails > 0) {
      backoff = {
        at: v.at,
        fails: Math.floor(v.fails),
        retryAfterS: Number.isFinite(Number(v.retryAfterS)) ? Math.max(0, Number(v.retryAfterS)) : null,
      }
    }
  } catch { /* 存储不可用(隐私模式/配额)时退回内存态 */ }

  const saveBackoff = (next) => {
    backoff = next
    try { storage?.set?.(next) } catch { /* 同上:存不进去不影响本轮加载 */ }
  }
  const backoffMs = (fails) => Math.min(
    policy.WORKER_BACKOFF_MAX_MS,
    policy.WORKER_BACKOFF_MS * 2 ** Math.max(0, fails - 1),
  )
  // Retry-After 是上游/Worker 明确要求的最小等待时间;与指数退避取较大者。
  const effectiveBackoffMs = () => Math.max(
    backoff.fails > 0 ? backoffMs(backoff.fails) : 0,
    Number.isFinite(Number(backoff.retryAfterS)) ? Number(backoff.retryAfterS) * 1000 : 0,
  )
  const backoffActive = (force) => !force
    && backoff.fails > 0
    && now() - backoff.at < effectiveBackoffMs()

  const stats = () => ({ runs, lastFetch })

  async function fetchSource(url, timeoutMs, cache = null) {
    const res = await fetchText(url, { timeoutMs, signal: controller?.signal, cache })
    const text = typeof res === 'string' ? res : res.text
    const parsed = parse(text, { now: now(), policy })
    if (!parsed || parsed.recs.length < minRecords) {
      return { url, ok: false, reason: 'too-few-records', parsed }
    }
    return { url, ok: true, text, parsed, res: typeof res === 'string' ? null : res }
  }

  const evaluate = (source) => {
    const cls = classifyTle({ summary: source.parsed.summary, now: now(), policy })
    return { ...source, cls, usable: source.ok && cls.usable }
  }

  // 结果对象统一由这里构造:部分结果(本地快照先交付)与最终结果字段集合完全一致,
  // UI 无需猜测"这是不是半成品"。
  const buildResult = ({ best, notes, reasons, meta = null, workerCache = null, workerStaleAgeMs = null, retryAfterS = null, partial = false }) => {
    const cls = best.cls
    const degradedReasons = [...cls.reasons, ...reasons]
    if (best.parsed.dropped?.length) degradedReasons.push('future-outliers-quarantined')
    const degraded = degradedReasons.some((r) => DEGRADING_REASONS.has(r))
      || notes.some((n) => DEGRADING_REASONS.has(n))
    return {
      ok: true,
      aborted: false,
      fromCache: false,
      // partial=true:本地可用快照已先行交付,Worker 回源仍在后台进行
      partial,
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
      workerCache,
      workerStaleAgeMs,
      retryAfterS,
      error: null,
    }
  }

  async function run({ emitLocal, force = false } = {}) {
    runs++
    controller = new AbortController()
    const notes = []
    const reasons = []
    // Worker / 上游通过 Retry-After 给出的最小等待秒数;随结果上报给 UI 与退避逻辑
    let retryAfterS = null
    const isAborted = () => disposed || controller.signal.aborted

    try {
      // 1) 本地快照。force(手动 ⟳)复用上一轮已解析的本地数据(若有),
      //    只把网络请求留给 Worker;首次 force 仍会读本地文件(no-store 绕开浏览器缓存)。
      let local = null
      // 只有“当前展示的仍是本地快照或本地比上次 Worker 结果更新”时才复用内存本地;
      // 若当前已展示更新的一份 Worker 数据,force 仍要重新读本地(避免刷新失败后退回旧快照)。
      const reuseLocal = force && lastLocalSource && (!last
        || last.source === 'local'
        || Number(last.referenceEpochMs) <= lastLocalSource.parsed.epochRef)
      if (reuseLocal) {
        // 重新按当前时间评估年龄/状态,复用同一份解析结果但不沿用旧 cls
        local = evaluate(lastLocalSource)
        lastLocalSource = local
      } else {
        try {
          local = evaluate(await fetchSource(urls.local, policy.LOCAL_TIMEOUT_MS, force ? NO_STORE : null))
          if (!local.usable) {
            notes.push('local-unavailable')
            // 记录数不足等更精确的原因一并上报(交互层的 TLE_REASON_COPY 已为其准备文案)
            if (local.reason) notes.push(local.reason)
          } else {
            lastLocalSource = local
          }
        } catch {
          if (isAborted()) return abortedResult()
          notes.push('local-unavailable')
          local = null
        }
      }
      if (isAborted()) return abortedResult()

      let best = local && local.usable ? local : null
      // 当前已交付的 Worker 数据若比刚读到的本地快照更新,继续以它为准;
      // 否则本轮刷新失败会把界面退回旧快照(force/自动刷新都可能触发)。
      if (best && lastBestSource?.usable && lastBestSource.parsed.epochRef > best.parsed.epochRef) {
        // 按“现在”重新评估年龄/状态:旧的 cls.ageMs 会让自动回源被误判为无需刷新
        best = evaluate(lastBestSource)
        lastBestSource = best
      }
      // 是否需要回源只看"本地快照够不够新"(FRESH_MS),与徽标口径(≤24h 实时)无关:
      // 快照在 6~24h 之间仍然算实时,但仍应尝试后台更新。
      // force(用户手动 ⟳)必须跳过 localFresh 短路,真正请求 Worker/站点快照并绕开缓存(A-07)。
      const localFresh = !force && Boolean(best && best.cls.ageMs <= policy.FRESH_MS)

      // 渐进呈现:本地可用但不新鲜时,先把本地这份交给 UI(首屏不再被 Worker 回源阻塞),
      // 状态如实标注 stale/expired,绝不标成实时;Worker 仍在后台回源。
      // 本地 fresh(不需要回源)与本地不可用(必须等 Worker)都不交付部分结果。
      // 手动 force + 本地本来仍新鲜时也不交付部分结果:UI 已有同一份数据,
      // 重复 apply 只会重置 SGP4 推算帧(旧数据场景仍交付,首屏不被回源阻塞)。
      const localAgeFresh = Boolean(best && best.url === urls.local && best.cls.ageMs <= policy.FRESH_MS)
      if (best && !localFresh && emitLocal && !(force && localAgeFresh)) {
        if (isAborted()) return abortedResult()
        emitLocal(buildResult({ best, notes: [...notes], reasons: [], partial: true }))
      }

      // 2) 本地不新鲜才回源 Worker;取参考纪元更新的一份(更旧的数据不得冒充实时)
      if (!localFresh) {
        // 退避只在"手上已有可用数据"时生效:没有任何数据时必须去试,否则用户会被卡在空白页。
        if (best && backoffActive(force)) {
          notes.push('worker-backoff')
        } else {
          let worker = null
          try {
            // force 请求 Worker 也禁用浏览器缓存:否则 max-age / 站点 1h 缓存会吞掉刷新
            worker = evaluate(await fetchSource(urls.worker, policy.WORKER_TIMEOUT_MS, force ? NO_STORE : null))
            if (!worker.usable) {
              notes.push('worker-unavailable')
              if (worker.reason) notes.push(worker.reason)
            }
          } catch (e) {
            if (isAborted()) return abortedResult()
            // Worker 明确返回了失败原因码就映射成稳定原因码,否则退回通用 worker-failed
            notes.push((e && e.code && UPSTREAM_ERROR_NOTES[e.code]) || 'worker-failed')
            retryAfterS = Number.isFinite(Number(e && e.retryAfterS)) ? Number(e.retryAfterS) : null
            worker = null
          }
          if (isAborted()) return abortedResult()
          if (worker && worker.usable) {
            saveBackoff({ at: 0, fails: 0 })
            if (!best || worker.parsed.epochRef > best.parsed.epochRef) {
              if (best) notes.push('local-snapshot-stale')
              best = worker
            } else {
              notes.push('worker-older-than-local')
            }
          } else {
            // 来源失败:只记备注 + 进入退避,绝不把整模块打成降级(数据年龄自己会说话)。
            // Retry-After 与指数退避取较大者,避免在上游明确要求等待时仍按短周期重试。
            saveBackoff({
              at: now(),
              fails: backoff.fails + 1,
              retryAfterS: retryAfterS ?? backoff.retryAfterS ?? null,
            })
          }
        }
      } else {
        notes.push('worker-not-needed')
      }

      if (!best) {
        // 稳定原因码,中文由 copy.js 的 errorReason 翻译
        return errorResult('tle-unavailable', notes, retryAfterS)
      }

      // 2b) Worker 响应头契约:stale 副本 / 边缘缓存命中 / 上游失败原因
      let workerCache = null
      let workerStaleAgeMs = null
      if (best.url === urls.worker) {
        const sig = readWorkerSignals(best.res)
        workerCache = sig.cache
        workerStaleAgeMs = sig.staleAgeMs
        retryAfterS = retryAfterS ?? sig.retryAfterS
        if (sig.stale) {
          notes.push('worker-stale-copy')
          reasons.push('worker-stale-copy')
        }
        if (sig.upstreamError && UPSTREAM_ERROR_NOTES[sig.upstreamError]) {
          notes.push(UPSTREAM_ERROR_NOTES[sig.upstreamError])
        }
        // 备用上游(站点构建快照等)必须如实标注,不能顶着主源的名字
        if (sig.upstreamName && sig.upstreamName !== 'celestrak') {
          notes.push(sig.upstreamName === 'snapshot' ? 'worker-source-snapshot' : 'worker-source-alt')
        }
        if (sig.cache === 'HIT') notes.push('worker-cache-hit')
      }

      // 3) 元数据(可选):严格校验 + 与实际记录数交叉核对
      let meta = null
      try {
        const res = await fetchText(urls.meta, {
          timeoutMs: policy.META_TIMEOUT_MS,
          signal: controller?.signal,
          cache: force ? NO_STORE : null,
        })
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

      lastBestSource = best
      return buildResult({ best, notes, reasons, meta, workerCache, workerStaleAgeMs, retryAfterS, partial: false })
    } catch (e) {
      if (disposed) return abortedResult()
      return errorResult(String(e?.message || e), notes, retryAfterS)
    }
  }

  function start(cbs = new Set(), force = false) {
    const emitLocal = (partial) => {
      for (const cb of cbs) {
        // 回调异常不得影响加载本身
        try { cb(partial) } catch { /* ignore */ }
      }
    }
    const p = run({ emitLocal, force }).then((r) => {
      if (r.ok && !r.aborted) {
        last = r
        lastFetch = now()
      }
      return r
    })
    inflight = p
    inflightCbs = cbs
    const clear = () => {
      if (inflight === p) {
        inflight = null
        inflightCbs = null
      }
    }
    p.then(clear, clear)
    return p
  }

  // onLocal(partial):本地快照可用且仍需回源时,先交付一份与最终结果同形状的部分结果。
  // 并发合并进来的调用方同样要拿到这份部分结果,否则它会一直停在 loading。
  async function load({ force = false, onLocal } = {}) {
    if (disposed) return abortedResult()
    if (inflight) {
      if (!force) {
        if (onLocal) inflightCbs?.add(onLocal)
        return inflight
      }
      // in-flight 期间的强制刷新:等当前轮结束后再跑一轮,且只追加一轮
      if (!followUp) {
        const cbs = new Set()
        if (onLocal) cbs.add(onLocal)
        followUpCbs = cbs
        followUp = inflight
          .then(() => {
            followUp = null
            return disposed ? abortedResult() : start(cbs, true)
          })
          .catch((e) => {
            followUp = null
            throw e
          })
      } else if (onLocal) {
        followUpCbs?.add(onLocal)
      }
      return followUp
    }
    // 缓存命中:没有新的本地请求发生,不交付部分结果
    if (!force && last && now() - lastFetch < policy.REFRESH_MS) return { ...last, fromCache: true }
    const cbs = new Set()
    if (onLocal) cbs.add(onLocal)
    return start(cbs, force)
  }

  function dispose() {
    disposed = true
    try { controller?.abort() } catch { /* ignore */ }
  }

  return { load, dispose, stats }
}

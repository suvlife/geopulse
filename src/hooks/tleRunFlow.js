// 第三轮:hook 侧"一轮加载"的状态编排(框架无关,便于离线确定性测试)。
//
// 为什么单独抽出来:渐进呈现要求"本地可用快照立即渲染 + Worker 后台回源",
// 这中间的状态迁移(loading → refreshing、部分结果已应用后最终结果被 abort /
// 失败 / 仍是同一份数据时不得清空或改写)必须能被离线确定性地验证。
//
// 契约(与 tests/tle-progressive.test.js 锁定):
//   1) loading / refreshing 只由 createLoadTracker 的"所有轮次都结束"决定;
//   2) onLocal 交付的部分结果立即应用,应用后立刻按 tracker 落 flags
//      (此时数据非空 → loading=false, refreshing=true);
//   3) 最终结果被 abort:只落 flags,已渲染数据与状态一律不动;
//   4) 最终结果失败:手上已有数据就走"刷新失败"(不覆盖成加载失败),没有数据才报 error;
//   5) 最终结果与已应用的部分结果是同一份数据:只更新状态,keepFrame=true,
//      不得重置 SGP4 推算帧。
import { shouldApplyResult, isSameDataset } from './tleLoader.js'

const failure = (error) => ({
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
  sourceNotes: [],
  workerCache: null,
  workerStaleAgeMs: null,
  error,
})

export function createTleRunFlow({
  loader,
  tracker,
  apply,
  hasData,
  setFlags,
  isAlive = () => true,
  beginRound,
  onRefreshFailed,
  onFatalError,
  settleProgress,
}) {
  async function run(force = false) {
    const round = { partial: null }
    tracker.begin()
    beginRound?.({ hasData: hasData() })

    let r
    try {
      r = await loader.load({
        force,
        onLocal: (partial) => {
          if (!isAlive() || !partial || !partial.ok) return
          round.partial = partial
          // 本地可用快照立即渲染:首屏不再被 Worker 回源阻塞
          apply(partial, { keepFrame: false })
          settleProgress?.(partial)
          // 数据已到位:立刻退出 loading,转为 refreshing(仍由 tracker 统一裁决)
          setFlags(tracker.flags({ hasData: hasData() }))
        },
      })
    } catch (e) {
      r = failure(String(e?.message || e))
    }
    if (!r) r = failure('TLE 加载结果为空')

    tracker.end()
    const flags = tracker.flags({ hasData: hasData() })

    // 卸载 / 中止:只落 flags。已渲染的数据与状态一律不得清空或改写。
    if (!isAlive() || r.aborted) {
      setFlags(flags)
      return r
    }

    if (!r.ok) {
      // 手上已有数据(本轮部分结果或上一轮留下的)时,只能记"刷新失败",不得覆盖成加载失败
      if (hasData()) onRefreshFailed?.(r)
      else onFatalError?.(r)
      setFlags(flags)
      return r
    }

    // 缓存命中(fromCache)不得重新应用;与已应用的部分结果是同一份数据时也不重置推算帧
    if (shouldApplyResult(r)) {
      apply(r, { keepFrame: Boolean(round.partial) && isSameDataset(round.partial, r) })
      settleProgress?.(r)
    }
    setFlags(flags)
    return r
  }

  return { run }
}

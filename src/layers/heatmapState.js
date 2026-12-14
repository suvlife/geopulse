// 懒加载热力图的真实渲染状态（A-40）。
//
// quakeLayers 的 LazyHeatmapLayer 在 chunk 加载成功/失败时更新这里；Legend 与 App
// 订阅同一份状态，保证“图例/脉冲”和地图上真正渲染的图层一致：
//   idle | loading | ready | failed
// 失败时地图回退散点，图例也必须回退到散点口径，不能继续展示热力色阶。
// 本模块零依赖，可被首屏组件安全引用。

let state = 'idle'
const listeners = new Set()

export function getHeatmapLayerState() {
  return state
}

export function setHeatmapLayerState(next) {
  if (next === state) return state
  state = next
  for (const fn of listeners) {
    try { fn(state) } catch { /* 订阅方异常不影响图层加载 */ }
  }
  return state
}

export function resetHeatmapState() {
  return setHeatmapLayerState('idle')
}

/** 返回取消订阅函数 */
export function subscribeHeatmapLayerState(fn) {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => listeners.delete(fn)
}

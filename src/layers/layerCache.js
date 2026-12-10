// 图层/数组复用工具(性能专用)
//
// 背景:deck.gl 的 diffProps 对除 data/updateTriggers/extensions/transitions 之外的
// 所有 props 做引用比较(见 @deck.gl/core/src/lifecycle/props.ts 的 compareProps)。
// 每帧 new 一个图层实例 → 闭包 props(getPosition/renderSubLayers…)引用全变 →
// propsChanged 恒为 true → TileLayer.updateState 会 `tile.layers = null` 清空
// 全部瓦片子图层并重建 BitmapLayer(纹理重新上传)。
// 复用同一个实例时,deck 走 `this === oldLayer` 快速路径(_transferState 直接 return),
// 不会做 props diff,也不需要重新生成子图层。

const cache = new Map()

/**
 * 按 key 复用图层实例;deps 全部 Object.is 相等时返回上一轮的同一个实例。
 * 注意:被移出图层列表的实例会被 deck finalize,而 finalize 后的实例不能再次
 * _initialize(deck 内部 assert(!this.internalState)),所以必须配合
 * endLayerCachePass() 淘汰本轮没用到的缓存。
 */
export function reuseLayer(key, deps, factory) {
  const hit = cache.get(key)
  if (hit && hit.deps.length === deps.length && deps.every((d, i) => Object.is(d, hit.deps[i]))) {
    hit.used = true
    return hit.layer
  }
  const layer = factory()
  cache.set(key, { deps: deps.slice(), layer, used: true })
  return layer
}

/** 一轮图层构建结束后调用:淘汰本轮没用到的实例(它们已被 deck finalize)。 */
export function endLayerCachePass() {
  for (const [key, entry] of cache) {
    if (!entry.used) cache.delete(key)
    else entry.used = false
  }
}

/** 清空全部缓存(Deck 销毁后必须调用,否则新 Deck 会拿到已 finalize 的实例)。 */
export function clearLayerCache() {
  cache.clear()
}

function refill(state, items, key, predicate) {
  const flags = new Uint8Array(items.length)
  const out = []
  for (let i = 0; i < items.length; i++) {
    if (predicate(items[i], i)) {
      flags[i] = 1
      out.push(items[i])
    }
  }
  state.items = items
  state.key = key
  state.out = out
  state.flags = flags
  return out
}

/**
 * 稳定过滤:每帧都会重新判定成员,但成员集合没变时返回同一个数组实例。
 *
 * deck.gl 只在 `props.data !== oldProps.data` 时 invalidateAll(全部属性重算)。
 * 卫星位置每帧原地更新、data 数组却保持同一引用时,只有 updateTriggers 命中的
 * getPosition 属性会重算,半径/颜色/min-max 像素属性全部复用。
 *
 * @param {object} state 调用方持有的缓存对象
 * @param {Array} items 数据数组(按引用比较)
 * @param {*} key 判定语义标识(变化即全量重算)
 * @param {(item:any, index:number)=>boolean} predicate 纯函数,只依赖 items 与 key
 */
export function stableFilter(state, items, key, predicate) {
  const flags = state.flags
  if (state.items !== items || state.key !== key || !state.out || !flags || flags.length !== items.length) {
    return refill(state, items, key, predicate)
  }
  for (let i = 0; i < items.length; i++) {
    if ((predicate(items[i], i) ? 1 : 0) !== flags[i]) return refill(state, items, key, predicate)
  }
  return state.out
}

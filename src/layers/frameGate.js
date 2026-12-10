// 渲染节流闸门(性能专用,纯逻辑,便于离线测试)
//
// 卫星地球的 rAF 循环每帧都要判断"要不要重建图层"。
// 原实现用 `${lon.toFixed(2)},${lat.toFixed(2)}` 拼字符串做相机指纹,
// 每帧(60fps)都分配一次字符串;这里改成数值四舍五入后直接比较,零分配。

const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0)

/**
 * @param {{minInterval?: number}} options 最小重建间隔(ms),默认 66 ≈ 15fps
 */
export function createFrameGate({ minInterval = 66 } = {}) {
  let lastFrame = -1
  let lastLon = NaN
  let lastLat = NaN
  let lastRender = -Infinity

  return {
    /**
     * @param {number} frame 上游推进的帧计数
     * @param {number} camLon 相机经度(GlobeView 的 viewState 可能嵌套在 viewId 下)
     * @param {number} camLat 相机纬度
     * @param {number} now rAF 时间戳
     * @returns {boolean} true 表示这一帧需要重建图层
     */
    shouldRender(frame, camLon, camLat, now) {
      const lon = round2(camLon)
      const lat = round2(camLat)
      // 相机位置变化时也要重绘(近/远侧轨道分割依赖相机)
      const changed = frame !== lastFrame || lon !== lastLon || lat !== lastLat
      if (!changed) return false
      if (now - lastRender < minInterval) return false
      lastFrame = frame
      lastLon = lon
      lastLat = lat
      lastRender = now
      return true
    },
    /** 强制下一帧重绘(选中/分组开关/轨道变化时用) */
    invalidate() {
      lastFrame = -1
    },
    reset() {
      lastFrame = -1
      lastLon = NaN
      lastLat = NaN
      lastRender = -Infinity
    },
  }
}

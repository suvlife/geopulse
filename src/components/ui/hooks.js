import { useEffect, useState } from 'react'
import { prefersReducedMotion } from '../../utils/interaction.js'
import { getHeatmapLayerState, subscribeHeatmapLayerState } from '../../layers/heatmapState.js'

/** 尊重系统"减少动态效果"设置；SSR 安全 */
export function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window === 'undefined' ? false : prefersReducedMotion(window))

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(!!mq.matches)
    onChange()
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  return reduced
}

/**
 * 热力图懒加载的真实状态（idle | loading | ready | failed）。
 * Legend / App 用它保证图例与地图上真正渲染的图层一致：失败时回退散点口径。
 */
export function useHeatmapLayerState() {
  const [state, setState] = useState(getHeatmapLayerState)
  useEffect(() => subscribeHeatmapLayerState(setState), [])
  return state
}

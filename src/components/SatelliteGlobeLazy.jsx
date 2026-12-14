import { Component, Suspense, lazy, useMemo, useState } from 'react'
import { COPY } from '../copy.js'

// 卫星地球懒加载包装:deck.gl GlobeView + @deck.gl/geo-layers(TileLayer)只有卫星模式用得到,
// 放进独立 chunk 后首屏不再为它付解析/执行成本。
//
// 集成方式(App.jsx 只需改一行 import):
//   - import SatelliteGlobe from './components/SatelliteGlobe.jsx'
//   + import SatelliteGlobe from './components/SatelliteGlobeLazy.jsx'
// props 与 SatelliteGlobe 完全一致(整体透传),无需改调用处。

const centerStyle = {
  position: 'absolute',
  top: '50%',
  left: '50%',
  transform: 'translate(-50%, -50%)',
  zIndex: 15,
}

function GlobeLoading() {
  return (
    <div className="map-loading" style={centerStyle} role="status" aria-live="polite">
      <span className="spinner" />
      {COPY.common.globeLoading}
    </div>
  )
}

export class GlobeErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error) {
    // 保留原始堆栈,便于定位 chunk 加载失败 / WebGL 初始化失败
    console.error('[SatelliteGlobe] chunk 载入失败', error)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="map-error" style={centerStyle} role="alert">
        <span>{COPY.common.globeLoadFailed}</span>
        <button
          type="button"
          className="refresh-btn"
          aria-label={COPY.common.globeRetry}
          title={COPY.common.globeRetry}
          onClick={() => this.props.onRetry?.()}
        >
          <span aria-hidden="true">⟳</span> 重新加载
        </button>
      </div>
    )
  }
}

export default function SatelliteGlobeLazy(props) {
  // version 变化 → 重新 lazy() + 重新挂载错误边界,避免 React.lazy 缓存失败的 import
  const [version, setVersion] = useState(0)
  const Globe = useMemo(() => lazy(() => import('./SatelliteGlobe.jsx')), [version])

  return (
    <GlobeErrorBoundary key={version} onRetry={() => setVersion((v) => v + 1)}>
      <Suspense fallback={<GlobeLoading />}>
        <Globe {...props} />
      </Suspense>
    </GlobeErrorBoundary>
  )
}

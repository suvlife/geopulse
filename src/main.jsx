import React from 'react'
import { createRoot } from 'react-dom/client'
import 'maplibre-gl/dist/maplibre-gl.css'
import './styles/tokens.css'   // 设计令牌（--gp-*）：必须先于 styles.css，颜色与尺度只有这一处定义
import './styles.css'
import './components/panels.css'   // 面板层视觉重构：同特异度时覆盖 styles.css，不重设 .panel 背景与毛玻璃
import './styles/motion.css'   // 减少动态效果 / 减少透明度：最后加载，优先级高于 styles.css
import App from './App.jsx'
import { COPY } from './copy.js'

// 生产 fallback:通用中文说明 + role=alert + 刷新按钮,不渲染 error.stack / 内部路径。
// 仅开发环境(showDetails=true)展示错误细节。导出纯组件便于 SSR/静态测试。
export function ErrorFallback({ error = null, showDetails = false, onReload = null }) {
  const reload = onReload || (() => {
    try { globalThis.location?.reload?.() } catch { /* ignore */ }
  })
  return (
    <div className="gp-error-boundary">
      <div role="alert" aria-labelledby="gp-error-title">
        <h1 id="gp-error-title">{COPY.common.errorBoundary.title}</h1>
        <p>{COPY.common.errorBoundary.detail}</p>
        <button type="button" className="gp-focusable" onClick={reload}>
          {COPY.common.errorBoundary.reload}
        </button>
        {showDetails && error && (
          <details className="gp-error-details">
            <summary>{COPY.common.errorBoundary.devTitle}</summary>
            <pre>{String(error?.stack || error?.message || error)}</pre>
          </details>
        )}
      </div>
    </div>
  )
}

export class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  componentDidCatch(error) { console.error('[GeoPulse] 未捕获错误', error) }
  render() {
    if (this.state.error) {
      return <ErrorFallback error={this.state.error} showDetails={Boolean(import.meta.env.DEV)} />
    }
    return this.props.children
  }
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null
if (rootEl) {
  createRoot(rootEl).render(
    <ErrorBoundary><App /></ErrorBoundary>
  )
}

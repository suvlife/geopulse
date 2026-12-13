import React from 'react'
import { createRoot } from 'react-dom/client'
import 'maplibre-gl/dist/maplibre-gl.css'
import './styles/tokens.css'   // 设计令牌（--gp-*）：必须先于 styles.css，颜色与尺度只有这一处定义
import './styles.css'
import './components/panels.css'   // 面板层视觉重构：同特异度时覆盖 styles.css，不重设 .panel 背景与毛玻璃
import './styles/motion.css'   // 减少动态效果 / 减少透明度：最后加载，优先级高于 styles.css
import App from './App.jsx'

class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  render() {
    if (this.state.error) {
      return (
        <pre style={{ color: '#ff6b6b', background: '#0a0e1a', padding: 20, fontSize: 13, whiteSpace: 'pre-wrap', minHeight: '100vh' }}>
          {String(this.state.error.stack || this.state.error)}
        </pre>
      )
    }
    return this.props.children
  }
}

createRoot(document.getElementById('root')).render(
  <ErrorBoundary><App /></ErrorBoundary>
)

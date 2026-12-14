import { useEffect, useRef } from 'react'
import { DATA_SOURCES, GUIDES, REALTIME_TYPES, guideById, guideHref, linkProps } from './index.js'

// 条目里的「数字 + 单位」单独包一层：等宽数字 + 不换行，扫读时数值不会和单位断成两行。
// 只处理带单位的数值，纯数字（年份、日期、版本号）保持原样，避免把日期切碎。
const NUM_UNIT = /(\d+(?:\.\d+)?\s?(?:km|ms|s|分钟|小时|天|秒|级|%|倍))/g

function renderItem(text) {
  const out = []
  let last = 0
  for (const m of text.matchAll(NUM_UNIT)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(<span key={m.index} className="help-num">{m[0]}</span>)
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

// 使用指南抽屉:纯展示组件。
// 当前显示哪篇指南由 guideId 决定(由 URL hash 驱动),关闭由外部传入 onClose。
// 未知 guideId 回退到总览,保证任何入口都不会渲染出空白面板。
export default function HelpPanel({ guideId, onClose }) {
  const panelRef = useRef(null)
  const openerRef = useRef(null)
  const closingRef = useRef(false)
  const guide = guideById(guideId) || GUIDES[0]

  // 挂载时记住打开抽屉的触发元素；卸载/关闭时把焦点还回去（独立挂载生命周期，
  // 不受 onClose 身份变化影响，也不会在每次指南切换时误还焦点）
  useEffect(() => {
    if (typeof document !== 'undefined') openerRef.current = document.activeElement
    return () => {
      closingRef.current = true
      const opener = openerRef.current
      if (opener && typeof opener.focus === 'function') opener.focus()
    }
  }, [])

  // 打开或切换指南时,把焦点和滚动位置移到面板顶部:
  // 键盘和读屏用户从标题开始读,不会停留在上一篇的底部
  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    el.scrollTop = 0
    el.focus()
  }, [guide.id])

  // Escape 关闭；Tab / Shift+Tab 在抽屉内循环（模态对话框焦点不能跑到背后的页面）
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key !== 'Tab') return
      const panel = panelRef.current
      if (!panel) return
      const nodes = [...panel.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )]
      if (!nodes.length) return
      const first = nodes[0]
      const last = nodes[nodes.length - 1]
      const active = document.activeElement
      if (!panel.contains(active)) { e.preventDefault(); panel.focus(); return }
      if (e.shiftKey) {
        if (active === first || active === panel) { e.preventDefault(); last.focus() }
      } else if (active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    // 真实模态：焦点一旦落到背景（指针/脚本/读屏），立即拉回抽屉；卸载归还触发元素时跳过
    const onFocusIn = (e) => {
      const panel = panelRef.current
      if (closingRef.current || !panel || panel.contains(e.target)) return
      panel.focus()
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [onClose])

  return (
    <>
      {/* 透明遮罩拦截抽屉外指针交互，使背景在模态期间不可点击/可聚焦；阻止 mousedown 默认行为以免焦点掉到 body */}
      <div className="help-scrim" aria-hidden="true" onMouseDown={(e) => e.preventDefault()} />
      <aside
      id="help-panel"
      className="help-panel"
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="help-title"
    >
      <div className="help-head">
        <h2 id="help-title" className="help-title">{guide.title}</h2>
        <button type="button" className="help-close" onClick={onClose} aria-label="关闭使用指南">
          <svg
            className="gp-icon gp-icon-sm"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
          <span>关闭</span>
        </button>
      </div>

      <nav className="help-nav" aria-label="指南目录">
        <ul>
          {GUIDES.map((g) => (
            <li key={g.id}>
              <a href={guideHref(g.id)} aria-current={g.id === guide.id ? 'page' : undefined}>{g.title}</a>
            </li>
          ))}
        </ul>
      </nav>

      <p className="help-summary">{guide.summary}</p>

      {guide.sections.map((section) => (
        <section key={section.heading} className="help-section">
          <h3>{section.heading}</h3>
          <ul>
            {section.items.map((item) => <li key={item}>{renderItem(item)}</li>)}
          </ul>
        </section>
      ))}

      {/* 来源明细:直接渲染 sources.js 的登记信息,不新增链接(外链在下方「相关链接」里) */}
      {guide.showSources && (
        <section className="help-section">
          <h3>来源明细</h3>
          <ul className="source-list">
            {DATA_SOURCES.map((s) => (
              <li key={s.id} className="source-item">
                <b className="source-name">{s.name}</b>
                <span className="source-meta"><span className="source-key">实时性</span>：{REALTIME_TYPES[s.realtime].label}（{REALTIME_TYPES[s.realtime].detail}）</span>
                <span className="source-meta"><span className="source-key">接入方式</span>：{s.access}</span>
                <span className="source-meta"><span className="source-key">刷新</span>：{s.refresh}</span>
                <span className="source-meta"><span className="source-key">降级</span>：{s.fallback}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="help-section">
        <h3>相关链接</h3>
        <ul className="help-links">
          {guide.links.map((link) => {
            const props = linkProps(link)
            if (!props) return null
            return (
              <li key={`${link.kind}:${link.to}`}>
                <a {...props}>
                  {link.label}
                  {link.kind === 'source' && <span aria-hidden="true"> ↗</span>}
                </a>
              </li>
            )
          })}
        </ul>
      </section>
      </aside>
    </>
  )
}

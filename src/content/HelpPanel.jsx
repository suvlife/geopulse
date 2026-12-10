import { useEffect, useRef } from 'react'
import { DATA_SOURCES, GUIDES, REALTIME_TYPES, guideById, guideHref, linkProps } from './index.js'

// 使用指南抽屉:纯展示组件。
// 当前显示哪篇指南由 guideId 决定(由 URL hash 驱动),关闭由外部传入 onClose。
// 未知 guideId 回退到总览,保证任何入口都不会渲染出空白面板。
export default function HelpPanel({ guideId, onClose }) {
  const panelRef = useRef(null)
  const guide = guideById(guideId) || GUIDES[0]

  // 打开或切换指南时,把焦点和滚动位置移到面板顶部:
  // 键盘和读屏用户从标题开始读,不会停留在上一篇的底部
  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    el.scrollTop = 0
    el.focus()
  }, [guide.id])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <aside id="help-panel" className="help-panel" ref={panelRef} tabIndex={-1} aria-labelledby="help-title">
      <div className="help-head">
        <h2 id="help-title" className="help-title">{guide.title}</h2>
        <button type="button" className="help-close" onClick={onClose} aria-label="关闭使用指南">✕ 关闭</button>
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
            {section.items.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </section>
      ))}

      {/* 来源明细:直接渲染 sources.js 的登记信息,不新增链接(外链在下方「相关链接」里) */}
      {guide.showSources && (
        <section className="help-section">
          <h3>来源明细</h3>
          <ul className="source-list">
            {DATA_SOURCES.map((s) => (
              <li key={s.id}>
                <b>{s.name}</b>
                <span className="source-meta">实时性：{REALTIME_TYPES[s.realtime].label}（{REALTIME_TYPES[s.realtime].detail}）</span>
                <span className="source-meta">接入方式：{s.access}</span>
                <span className="source-meta">刷新：{s.refresh}</span>
                <span className="source-meta">降级：{s.fallback}</span>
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
  )
}

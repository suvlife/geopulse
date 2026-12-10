import { useRef } from 'react'
import { MODES, modeIndex, panelToggleCopy } from '../../utils/interaction.js'
import StateBlock from './StateBlock.jsx'
import './gp-ui.css'

/**
 * 面板外框：landmark + 标题 + 状态徽标 + 折叠开关 + 状态块。
 * - 折叠时只隐藏 body（保留 DOM 与输入状态），焦点若在 body 内会被移回开关；
 * - Escape 只在焦点位于面板内、且不在输入框时触发 onEscape（取消选中）。
 */
export default function PanelFrame({
  mode,
  title,
  status = null,
  source = null,
  open = true,
  onToggle = null,
  onRetry = null,
  onEscape = null,
  className = '',
  children,
  footer = null,
}) {
  const bodyRef = useRef(null)
  const toggleRef = useRef(null)
  // 标题 id 与面板 id 采用 SEO 组的锚点约定:面板是 #<mode> 的落点,标题是 <mode>-title
  const titleId = `${mode}-title`
  const bodyId = `gp-panel-body-${mode}`
  const shortTitle = MODES[modeIndex(mode)]?.label || '数据'
  const copy = panelToggleCopy(open, shortTitle)
  // 只有"首次加载"才标 busy：轮询刷新若也标 busy 会让读屏反复播报
  const busy = status?.code === 'loading'
  // 视觉专家已在 styles.css 提供 .panel.is-stale / .panel.is-degraded 语义类
  const isStale = status?.code === 'stale-error' || status?.code === 'stale-delay'
    || status?.code === 'snapshot' || status?.code === 'snapshot-updating'
  const isDegraded = status?.code === 'degraded'

  const handleToggle = () => {
    // 折叠前把焦点移回开关，避免焦点随 body 一起从 tab 序消失
    if (open && typeof document !== 'undefined' && bodyRef.current?.contains(document.activeElement)) {
      toggleRef.current?.focus()
    }
    onToggle?.()
  }

  const handleKeyDown = (e) => {
    if (e.key !== 'Escape' || !onEscape) return
    const tag = e.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return // 输入框自己处理
    e.stopPropagation()
    onEscape()
  }

  return (
    <section
      className={`panel gp-panel${open ? '' : ' gp-panel-collapsed'}${isStale ? ' is-stale' : ''}${isDegraded ? ' is-degraded' : ''}${className ? ` ${className}` : ''}`}
      id={mode}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      data-mode={mode}
      data-status={status?.code || undefined}
      data-live={status?.live === true ? 'true' : status?.live === false ? 'false' : undefined}
      onKeyDown={handleKeyDown}
    >
      <div className="panel-title gp-panel-head">
        <h2 className="gp-panel-heading" id={titleId} tabIndex={-1}>{title}</h2>
        {status?.badge && <span className={status.badgeClass}>{status.badge}</span>}
        {source && <span className="gp-source section-sub">{source}</span>}
        {onToggle && (
          <button
            type="button"
            ref={toggleRef}
            className="gp-panel-toggle gp-btn-reset gp-focusable"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={copy.label}
            onClick={handleToggle}
          >
            {copy.text}
          </button>
        )}
      </div>
      <div className="gp-panel-body" id={bodyId} ref={bodyRef} hidden={!open}>
        <StateBlock status={status} onRetry={onRetry} />
        {children}
        {footer}
      </div>
    </section>
  )
}

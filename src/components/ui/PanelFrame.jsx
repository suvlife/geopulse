import { useEffect, useRef } from 'react'
import { MODES, modeIndex, panelToggleCopy } from '../../utils/interaction.js'
import StateBlock from './StateBlock.jsx'
import './gp-ui.css'

// 选中后持续校正"详情必须在可视区"的时长：覆盖照片 / 航线等异步内容的到达，
// 又不至于在用户已经开始浏览列表后还去动滚动条（用户一交互就立即停止）。
const REVEAL_GUARD_MS = 6000

/**
 * 面板外框：landmark + 标题 + 状态徽标 + 折叠开关 + 状态块。
 * - 折叠时只隐藏 body（保留 DOM 与输入状态），焦点若在 body 内会被移回开关；
 * - Escape 只在焦点位于面板内、且不在输入框时触发 onEscape（取消选中）。
 * - revealKey 变化（一次明确的选中动作）时，把 body 里带 [data-gp-detail] 的详情区滚进可视区域：
 *   面板自身就是滚动容器（桌面端 max-height + overflow-y:auto，移动端底部抽屉同理），
 *   所以直接改 panel.scrollTop，不动焦点、不用平滑滚动，也不会连带滚动整页；
 *   异步内容到达引起的布局变化会在短时间内继续校正，用户一旦自己滚动就立刻放手。
 */
export default function PanelFrame({
  mode,
  title,
  icon = null,
  status = null,
  source = null,
  open = true,
  onToggle = null,
  onRetry = null,
  onEscape = null,
  revealKey = null,
  className = '',
  children,
  footer = null,
}) {
  const sectionRef = useRef(null)
  const bodyRef = useRef(null)
  const toggleRef = useRef(null)
  // 移动端抽屉把手的拖拽手势状态(指针事件,不依赖框架)
  const dragRef = useRef({ active: false, startY: 0, moved: false, suppressClick: false })
  // 标题 id 与面板 id 采用 SEO 组的锚点约定:面板是 #<mode> 的落点,标题是 <mode>-title
  const titleId = `${mode}-title`
  const bodyId = `gp-panel-body-${mode}`
  const shortTitle = MODES[modeIndex(mode)]?.label || '数据'
  const copy = panelToggleCopy(open, shortTitle)
  // 只有"首次加载"才标 busy：轮询刷新若也标 busy 会让读屏反复播报
  const busy = status?.code === 'loading'
  // 徽标色调走 data-tone（live / demo / warn / error / muted），样式不再读类名组合；
  // 面板没给 badgeTone 时退回状态契约自带的 tone。
  const badgeTone = status?.badge ? (status.badgeTone || status.tone || 'muted') : undefined
  // 视觉专家已在 styles.css 提供 .panel.is-stale / .panel.is-degraded 语义类
  const isStale = status?.code === 'stale-error' || status?.code === 'stale-delay'
    || status?.code === 'snapshot' || status?.code === 'snapshot-updating'
  const isDegraded = status?.code === 'degraded'
  // 徽标已带来源（如 "USGS · 实时"）时不再另起一行重复来源
  const badgeText = typeof status?.badge === 'string' ? status.badge : ''
  const sourceText = typeof source === 'string' ? source : ''
  const showSource = !!sourceText && !badgeText.includes(sourceText)
  // 挂载时的 revealKey 基线：首次进入 / 切换模块不因历史选中令牌自动滚动
  const mountRevealRef = useRef(revealKey)
  // 是否已经发生过一次"明确的选中"；发生过之后，收起→展开仍要重新把详情滚进视野
  const hasRevealedRef = useRef(false)

  // 首次挂载 / 切换模块：面板从顶部开始阅读（不把详情区自动滚进视野）
  useEffect(() => {
    const section = sectionRef.current
    if (section) section.scrollTop = 0
  }, [mode])

  // 选中后详情必须可见：面板展开后把详情区滚进面板的可视范围。
  // 只在「选中动作」时触发（revealKey 变化），回放推进 / 轮询刷新不打扰用户。
  useEffect(() => {
    if (revealKey == null || !open) return
    // 挂载基线内的 revealKey 不是新的选中动作：保持 scrollTop = 0，不自动滚
    if (revealKey === mountRevealRef.current && !hasRevealedRef.current) return
    mountRevealRef.current = revealKey
    hasRevealedRef.current = true
    const section = sectionRef.current
    const body = bodyRef.current
    if (!section || !body) return
    const GAP = 8
    // 键盘选中后焦点不能停留在已被滚出可视区的列表行(A-28):
    // 滚动完成后把焦点移到详情区(tabindex=-1,preventScroll 避免二次滚动)。
    // 地图点选(焦点在地图 canvas,不在面板内)不抢焦点。
    let focusedDetail = false
    const focusDetail = () => {
      if (focusedDetail || typeof document === 'undefined') return
      const detail = body.querySelector?.('[data-gp-detail]')
      if (!detail) return
      const active = document.activeElement
      if (!active || !section.contains(active) || active === section) return
      detail.setAttribute('tabindex', '-1')
      detail.focus?.({ preventScroll: true })
      focusedDetail = true
    }
    const reveal = () => {
      const detail = body.querySelector?.('[data-gp-detail]')
      if (!detail) return
      const box = section.getBoundingClientRect?.()
      const rect = detail.getBoundingClientRect?.()
      if (!box || !rect || !(rect.height > 0)) return
      // 窄屏标题行吸顶时会盖住面板顶部，可视上边界要再让出标题实际高度
      const head = section.querySelector?.('.gp-panel-head')
      const sticky = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 860px)').matches
      const headH = sticky ? (head?.getBoundingClientRect?.().height || 0) : 0
      const top = box.top + headH + GAP
      if (rect.top >= top && rect.bottom <= box.bottom - GAP) return
      section.scrollTop += rect.top - top
    }
    reveal()
    focusDetail()

    // 详情里的照片 / 航线 / 错误提示是异步到的：卡片一变高，浏览器的滚动锚定就会把面板
    // 滚过详情（实测选中航班后详情顶部被滚到面板上方约 100px，等于"点了看不到"）。
    // 选中后的一小段时间内持续校正；用户一旦自己滚动 / 键盘操作就立刻放手，不跟用户抢。
    let alive = true
    let ro = null
    let timer = null
    const stop = () => {
      if (!alive) return
      alive = false
      ro?.disconnect()
      if (timer) clearTimeout(timer)
      section.removeEventListener('wheel', stop)
      section.removeEventListener('touchmove', stop)
      section.removeEventListener('keydown', stop)
      section.removeEventListener('pointerdown', stop)
    }
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { if (alive) reveal() })
      ro.observe(body)
      const detail = body.querySelector?.('[data-gp-detail]')
      if (detail) ro.observe(detail)
    }
    timer = setTimeout(stop, REVEAL_GUARD_MS)
    section.addEventListener('wheel', stop, { passive: true })
    section.addEventListener('touchmove', stop, { passive: true })
    section.addEventListener('keydown', stop)
    section.addEventListener('pointerdown', stop)
    return stop
  }, [revealKey, open])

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

  // ── 抽屉把手手势(A-27)─────────────────────────────────────────────
  // 向下拖 ≥28px 收起,向上拖 ≥28px 展开;不足阈值视为点击(切换)。触控目标 44px。
  const SHEET_DRAG_THRESHOLD = 28
  const onHandlePointerDown = (e) => {
    if (!onToggle) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const d = dragRef.current
    d.active = true
    d.startY = e.clientY
    d.moved = false
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* 旧浏览器 */ }
  }
  const onHandlePointerMove = (e) => {
    const d = dragRef.current
    if (!d.active) return
    if (Math.abs(e.clientY - d.startY) >= 8) d.moved = true
    // 阻止拖动时面板滚动/页面滚动;真正到阈值才在 pointerup 切换
    if (d.moved) e.preventDefault?.()
  }
  const onHandlePointerEnd = (e) => {
    const d = dragRef.current
    if (!d.active) return
    d.active = false
    try { e.currentTarget.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
    const dy = e.clientY - d.startY
    if (d.moved && Math.abs(dy) >= SHEET_DRAG_THRESHOLD) {
      // 向下拖 = 收起(仅在展开时);向上拖 = 展开(仅在收起时)
      if ((dy > 0 && open) || (dy < 0 && !open)) onToggle?.()
      d.suppressClick = true
    } else if (d.moved) {
      // 小幅拖动不切换,也不要把随后的 click 当成一次新的选择
      d.suppressClick = true
    }
  }
  const onHandleClick = () => {
    if (dragRef.current.suppressClick) {
      dragRef.current.suppressClick = false
      return
    }
    onToggle?.()
  }

  return (
    <section
      ref={sectionRef}
      className={`panel gp-panel${open ? '' : ' gp-panel-collapsed'}${isStale ? ' is-stale' : ''}${isDegraded ? ' is-degraded' : ''}${className ? ` ${className}` : ''}`}
      id={mode}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      data-mode={mode}
      data-status={status?.code || undefined}
      data-tone={badgeTone}
      data-live={status?.live === true ? 'true' : status?.live === false ? 'false' : undefined}
      onKeyDown={handleKeyDown}
    >
      {/* 移动端抽屉把手：可拖拽(阈值触发)的按钮,同时保留标题行“收起/展开”无障碍路径。
          仅 ≤860 显示,不占流,不改变收起态固定高度。 */}
      {onToggle && (
        <button
          type="button"
          className="gp-sheet-handle gp-btn-reset"
          aria-label={open ? `${shortTitle}面板：向下拖动收起，或点击收起` : `${shortTitle}面板：向上拖动展开，或点击展开`}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerEnd}
          onPointerCancel={() => { dragRef.current.active = false; dragRef.current.suppressClick = false }}
          onClick={onHandleClick}
        />
      )}
      <div className="panel-title gp-panel-head">
        <h2 className="gp-panel-heading" id={titleId} tabIndex={-1}>
          {icon && <span className="gp-panel-icon" aria-hidden="true">{icon} </span>}
          {title}
        </h2>
        {status?.badge && <span className={status.badgeClass}>{status.badge}</span>}
        {showSource && <span className="gp-source section-sub">{source}</span>}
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

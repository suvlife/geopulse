// 模块级状态块：加载 / 无数据 / 请求失败 / 旧数据 / 降级 / 历史快照
// ready 与 refreshing 不渲染，避免每次轮询都产生噪音
const RETRYABLE = new Set(['error', 'stale-error', 'stale-delay', 'empty', 'loading'])

export default function StateBlock({ status, onRetry }) {
  if (!status) return null
  const { code, tone, headline, detail, alert } = status
  if (code === 'ready' || code === 'refreshing' || code === 'unknown') return null

  const cls = tone === 'error' ? 'error-tip gp-state gp-state-error' : `gp-state gp-state-${tone}`

  return (
    <div className={cls} role={alert ? 'alert' : undefined} data-status={code}>
      <p className="gp-state-title">{headline}</p>
      {detail && <p className="gp-state-detail">{detail}</p>}
      {onRetry && RETRYABLE.has(code) && (
        <button type="button" className="gp-state-action gp-btn-reset gp-focusable" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  )
}

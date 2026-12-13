// 开关型 chip（热力图 / 星座分组 / 预报机构 / 船型过滤）
// gp-chip 是统一的 chip 体系：选中态读 aria-pressed，计数用 .group-count 右对齐
export default function ToggleChip({ active = false, className = 'toggle-btn', onClick, label, style, children }) {
  return (
    <button
      type="button"
      className={`${className}${active ? ' active' : ''} gp-chip gp-focusable`}
      aria-pressed={!!active}
      aria-label={label}
      style={style}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

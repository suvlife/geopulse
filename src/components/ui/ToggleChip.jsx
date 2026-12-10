// 开关型 chip（热力图 / 星座分组 / 预报机构 / 船型过滤）
export default function ToggleChip({ active = false, className = 'toggle-btn', onClick, label, style, children }) {
  return (
    <button
      type="button"
      className={`${className}${active ? ' active' : ''} gp-focusable`}
      aria-pressed={!!active}
      aria-label={label}
      style={style}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

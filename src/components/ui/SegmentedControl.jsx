// 单选分段控件：role=group + aria-pressed（不引入 radiogroup，避免必须接管方向键）
export default function SegmentedControl({
  label,
  options = [],
  value,
  onChange,
  className = 'seg',
  buttonClassName = 'seg-btn',
}) {
  return (
    <div className={className} role="group" aria-label={label}>
      {options.map((o) => {
        const v = o.value ?? o.key
        const active = v === value
        return (
          <button
            key={String(v)}
            type="button"
            className={`${buttonClassName}${active ? ' active' : ''} gp-focusable`}
            aria-pressed={active}
            onClick={() => onChange?.(v)}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

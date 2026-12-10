// 带标签、清除按钮与结果播报的搜索框
export default function SearchField({
  id,
  label,
  placeholder,
  value = '',
  onChange,
  countText = '',
  inputClassName = 'search-input',
}) {
  const countId = `${id}-count`
  return (
    <div className="gp-search">
      <label className="gp-sr-only" htmlFor={id}>{label}</label>
      <input
        id={id}
        className={`${inputClassName} gp-focusable`}
        type="text"
        inputMode="search"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        aria-describedby={countId}
        onChange={(e) => onChange?.(e.target.value)}
        onKeyDown={(e) => {
          // Escape 在输入框里只清空关键词，不触发面板的"取消选中"
          if (e.key === 'Escape' && value) { e.stopPropagation(); onChange?.('') }
        }}
      />
      {value && (
        <button
          type="button"
          className="gp-search-clear gp-btn-reset gp-focusable"
          aria-label="清除搜索关键词"
          onClick={() => onChange?.('')}
        >
          ×
        </button>
      )}
      <p className="gp-sr-only" id={countId} aria-live="polite">{countText}</p>
    </div>
  )
}

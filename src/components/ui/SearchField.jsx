import { useRef } from 'react'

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
  const inputRef = useRef(null)
  // 清空后焦点必须回到输入框（清除按钮本身会消失，焦点不能掉到 body）
  const clearValue = () => {
    onChange?.('')
    inputRef.current?.focus?.()
    // 状态更新提交后再兜底一次（部分浏览器在按钮卸载瞬间会把焦点移走）
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => inputRef.current?.focus?.())
    }
  }
  return (
    <div className="gp-search">
      <label className="gp-sr-only" htmlFor={id}>{label}</label>
      <input
        id={id}
        ref={inputRef}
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
          if (e.key === 'Escape' && value) { e.stopPropagation(); clearValue() }
        }}
      />
      {value && (
        <button
          type="button"
          className="gp-search-clear gp-btn-reset gp-focusable"
          aria-label="清除搜索关键词"
          onClick={clearValue}
        >
          ×
        </button>
      )}
      <p className="gp-sr-only" id={countId} aria-live="polite">{countText}</p>
    </div>
  )
}

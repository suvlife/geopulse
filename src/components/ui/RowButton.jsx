// 列表行：原来是 <div onClick>，改为真实 button（键盘可达 + 读屏可读）
export default function RowButton({ active = false, className = '', onClick, children, ...rest }) {
  return (
    <button
      type="button"
      className={`${className} gp-row-btn gp-focusable`.trim()}
      aria-current={active ? 'true' : 'false'}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  )
}

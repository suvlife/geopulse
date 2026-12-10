// 唯一的播报通道：只有"值得打断"的状态变化与选中变化才写入这里
export default function LiveRegion({ text = '', assertive = false }) {
  return (
    <div className="gp-sr-only" aria-live={assertive ? 'assertive' : 'polite'} aria-atomic="true">
      {text}
    </div>
  )
}

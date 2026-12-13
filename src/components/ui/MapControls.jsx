// 地图控件簇：复位视野 / 定位选中。
// 缩放沿用 MapLibre 自带按钮（App 在初始化后把它们的 aria-label 改成中文）。
// 图标是内联 SVG（描边与尺寸由 .gp-icon 统一给，跟随 currentColor，不引入图片文件或新依赖）；
// 文字标签在窄屏收起成纯图标，可访问名称始终来自 aria-label，鼠标悬停另有 title 提示。
const ICON_PROPS = { className: 'gp-icon', viewBox: '0 0 20 20', 'aria-hidden': 'true' }

// 复位视野：四角取景框 + 中心点（回到默认视角 / 贴合数据范围）
const ResetIcon = () => (
  <svg {...ICON_PROPS}>
    <path d="M3 7.2V4.6a1.6 1.6 0 0 1 1.6-1.6h2.6" />
    <path d="M12.8 3h2.6A1.6 1.6 0 0 1 17 4.6v2.6" />
    <path d="M17 12.8v2.6a1.6 1.6 0 0 1-1.6 1.6h-2.6" />
    <path d="M7.2 17H4.6A1.6 1.6 0 0 1 3 15.4v-2.6" />
    <circle cx="10" cy="10" r="1.5" />
  </svg>
)

// 定位选中：准星（把镜头拉回当前选中的目标）
const LocateIcon = () => (
  <svg {...ICON_PROPS}>
    <circle cx="10" cy="10" r="4.2" />
    <path d="M10 2.4v2.8M10 14.8v2.8M2.4 10h2.8M14.8 10h2.8" />
  </svg>
)

export default function MapControls({ onReset, onLocate, canLocate = false, locateLabel }) {
  return (
    <div className="gp-map-controls" role="group" aria-label="地图控制">
      <button
        type="button"
        className="gp-map-btn gp-btn-reset gp-focusable"
        aria-label="复位地图视野到当前模块的默认视角"
        title="复位视野"
        onClick={() => onReset?.()}
      >
        <ResetIcon />
        <span className="gp-map-btn-label">复位视野</span>
      </button>
      <button
        type="button"
        className="gp-map-btn gp-btn-reset gp-focusable"
        aria-label={locateLabel || '定位到当前选中的目标'}
        aria-disabled={!canLocate}
        title="定位选中"
        onClick={() => { if (canLocate) onLocate?.() }}
      >
        <LocateIcon />
        <span className="gp-map-btn-label">定位选中</span>
      </button>
    </div>
  )
}

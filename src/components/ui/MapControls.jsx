// 地图控件簇：复位视野 / 定位选中。
// 缩放沿用 MapLibre 自带按钮（App 在初始化后把它们的 aria-label 改成中文）。
export default function MapControls({ onReset, onLocate, canLocate = false, locateLabel }) {
  return (
    <div className="gp-map-controls" role="group" aria-label="地图控制">
      <button
        type="button"
        className="gp-map-btn gp-btn-reset gp-focusable"
        aria-label="复位地图视野到当前模块的默认视角"
        onClick={() => onReset?.()}
      >
        复位视野
      </button>
      <button
        type="button"
        className="gp-map-btn gp-btn-reset gp-focusable"
        aria-label={locateLabel || '定位到当前选中的目标'}
        aria-disabled={!canLocate}
        onClick={() => { if (canLocate) onLocate?.() }}
      >
        定位选中
      </button>
    </div>
  )
}

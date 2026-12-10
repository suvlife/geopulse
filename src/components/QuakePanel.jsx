import { useMemo, useRef } from 'react'
import { magColor } from '../utils/scales.js'
import { fmtTime } from '../utils/geo.js'
import { FEED_MIN_MAG } from '../hooks/useEarthquakes.js'
import PanelFrame from './ui/PanelFrame.jsx'
import RowButton from './ui/RowButton.jsx'
import SegmentedControl from './ui/SegmentedControl.jsx'
import ToggleChip from './ui/ToggleChip.jsx'
import {
  STALE_MS, resolveDataStatus, statusCopy, resultCountCopy,
} from '../utils/interaction.js'

function timeAgo(t, now) {
  const m = Math.floor((now - t) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

const RANGES = [
  { key: 'day', label: '24 小时' },
  { key: 'week', label: '7 天' },
  { key: 'month', label: '30 天' },
]

const LIST_LIMIT = 100

export default function QuakePanel({
  quakes, params, setParams, selected, onSelect, loading, error, now,
  updatedAt = null, status = null, open = true, onToggle = null, onRetry = null, onClear = null,
}) {
  const stats = useMemo(() => {
    if (!quakes.length) return { max: null, m5: 0, latest: null }
    let max = quakes[0]
    let m5 = 0
    for (const q of quakes) {
      if (q.mag > max.mag) max = q
      if (q.mag >= 5) m5++
    }
    return { max, m5, latest: quakes[0] }
  }, [quakes])

  // 架构专家新增状态字段前，先用现有字段防御性兜底
  const st = status ?? statusCopy(
    resolveDataStatus({
      loading, error, count: quakes.length, updatedAt, now, staleMs: STALE_MS.quake,
    }),
    { module: 'quake', error, updatedAt, now },
  )

  const rows = quakes.slice(0, LIST_LIMIT)
  const countText = resultCountCopy({ shown: quakes.length, total: quakes.length, unit: '条', limit: LIST_LIMIT })
  const listRef = useRef(null)

  // 取消选中后焦点必须回到列表行（详情卡卸载会让焦点丢失）
  const clearSelection = () => {
    const row = listRef.current?.querySelector('.quake-row[aria-current="true"]')
    onClear?.()
    if (row) requestAnimationFrame(() => row.focus?.())
  }

  return (
    <PanelFrame
      mode="quake"
      title="🌍 全球地震监测"
      source="USGS"
      status={st}
      open={open}
      onToggle={onToggle}
      onRetry={onRetry}
      onEscape={clearSelection}
    >
      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{loading ? '…' : quakes.length}</div>
          <div className="stat-label">地震总数</div>
        </div>
        <div className="stat-card">
          <div className="stat-value" style={{ color: stats.max ? `rgb(${magColor(stats.max.mag).join(',')})` : undefined }}>
            {stats.max ? `M${stats.max.mag.toFixed(1)}` : '—'}
          </div>
          <div className="stat-label">最大震级</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{stats.m5}</div>
          <div className="stat-label">M5+ 强震</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.latest ? timeAgo(stats.latest.time, now) : '—'}</div>
          <div className="stat-label">最近一次</div>
        </div>
      </div>

      <div className="control-row">
        <SegmentedControl
          label="时间范围"
          options={RANGES}
          value={params.range}
          onChange={(range) => setParams((p) => ({ ...p, range }))}
        />
      </div>
      {FEED_MIN_MAG[params.range] > 0 && (
        <div className="detail-meta">30 天档只包含 M{FEED_MIN_MAG[params.range]}+ 地震(节省流量的免费源限制)</div>
      )}

      <div className="control-row">
        <label className="slider-label">
          最小震级 <b>M{params.minMag.toFixed(1)}</b>
          <input
            type="range" min="0" max="6" step="0.5" value={params.minMag}
            aria-label="最小震级筛选"
            aria-valuetext={`M${params.minMag.toFixed(1)}`}
            onChange={(e) => setParams((p) => ({ ...p, minMag: +e.target.value }))}
          />
        </label>
      </div>

      <div className="control-row wrap">
        <SegmentedControl
          label="着色方式"
          options={[{ key: 'mag', label: '按震级着色' }, { key: 'depth', label: '按深度着色' }]}
          value={params.colorBy}
          onChange={(colorBy) => setParams((p) => ({ ...p, colorBy }))}
        />
        <ToggleChip
          active={params.heatmap}
          onClick={() => setParams((p) => ({ ...p, heatmap: !p.heatmap }))}
        >🔥 热力图</ToggleChip>
      </div>

      {selected ? (
        <div className="detail-card" role="group" aria-label="选中的地震详情">
          <div className="detail-head">
            <span className="mag-badge" style={{ background: `rgb(${magColor(selected.mag).join(',')})` }}>
              M{selected.mag.toFixed(1)}
            </span>
            <span className="detail-place">{selected.place}</span>
            {onClear && (
              <button
                type="button"
                className="gp-detail-close gp-btn-reset gp-focusable"
                aria-label="取消选中这条地震"
                onClick={clearSelection}
              >×</button>
            )}
          </div>
          <div className="detail-meta">
            {fmtTime(selected.time)} · 深度 {selected.depth.toFixed(0)} km
            {selected.tsunami && <span className="tsunami"> ⚠️ 位于海啸预警区</span>}
          </div>
          <a href={selected.url} target="_blank" rel="noreferrer" className="detail-link">USGS 详情 ↗</a>
        </div>
      ) : (
        <p className="gp-hint">暂未选中地震。可在下方列表或地图上点选一条，查看深度与详情链接。</p>
      )}

      <div className="list-title">
        最新地震（点击定位）
        <span className="section-sub">{countText}</span>
      </div>
      <div className="quake-list" ref={listRef}>
        {rows.map((q) => (
          <RowButton
            key={q.id}
            className={selected?.id === q.id ? 'quake-row active' : 'quake-row'}
            active={selected?.id === q.id}
            onClick={() => onSelect(q)}
          >
            <span className="mag-badge" style={{ background: `rgb(${magColor(q.mag).join(',')})` }}>
              {q.mag.toFixed(1)}
            </span>
            <div className="quake-info">
              <div className="quake-place">{q.place}</div>
              <div className="quake-meta">{timeAgo(q.time, now)} · 深 {q.depth.toFixed(0)} km</div>
            </div>
          </RowButton>
        ))}
        {!loading && !quakes.length && <div className="empty">当前筛选条件下暂无地震记录</div>}
      </div>
    </PanelFrame>
  )
}

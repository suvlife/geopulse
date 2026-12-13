import { useMemo, useRef, useState } from 'react'
import { SHIP_TYPE_COLORS, SHIP_TYPE_LABELS } from '../data/shipData.js'
import PanelFrame from './ui/PanelFrame.jsx'
import RowButton from './ui/RowButton.jsx'
import SearchField from './ui/SearchField.jsx'
import SegmentedControl from './ui/SegmentedControl.jsx'
import ToggleChip from './ui/ToggleChip.jsx'
import {
  STALE_MS, resolveDataStatus, statusCopy, resultCountCopy,
} from '../utils/interaction.js'
import { COPY, badge } from '../copy.js'

const LIST_LIMIT = 200

function topCountries(ships, n = 8) {
  const c = {}
  for (const s of ships) c[s.country] = (c[s.country] || 0) + 1
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n)
}

export default function ShipPanel({
  ships, selected, onSelect, mode, error, source,
  colorBy, setColorBy, visibleTypes, setVisibleTypes,
  visibleCountries, setVisibleCountries,
  simSpeed, setSimSpeed, resetSim, simTimeRef,
  updatedAt = null, status = null, open = true, onToggle = null, onRetry = null, onClear = null,
  revealKey = null,
}) {
  const [query, setQuery] = useState('')

  const stats = useMemo(() => {
    const byType = {}
    for (const s of ships) byType[s.type] = (byType[s.type] || 0) + 1
    return { byType, total: ships.length, countries: topCountries(ships) }
  }, [ships])

  const filtered = useMemo(() => {
    const q = query.trim().toUpperCase()
    let list = ships
    if (q) list = list.filter((s) => s.name.toUpperCase().includes(q) || String(s.mmsi).includes(q))
    if (visibleCountries.size) list = list.filter((s) => visibleCountries.has(s.country))
    return list.filter((s) => visibleTypes[s.type] !== false)
  }, [ships, query, visibleTypes, visibleCountries])

  const st = status ?? statusCopy(
    resolveDataStatus({
      connecting: mode === 'connecting',
      error,
      count: ships.length,
      updatedAt,
      now: Date.now(),
      staleMs: STALE_MS.ship,
      demo: mode === 'demo',
    }),
    { module: 'ship', error, updatedAt },
  )

  // 内容组:连接中且视野内还没有船时显示加载态;错误文案由 useShips 从 copy.js 生成
  const pending = mode === 'connecting' && !ships.length
  const hasFilter = Boolean(query.trim()) || visibleCountries.size > 0
    || Object.values(visibleTypes).some((v) => v === false)
  const badgeText = mode === 'demo' ? COPY.ship.badge.demo : badge(COPY.ship.source, COPY.ship.badge[mode])
  const panelStatus = {
    ...st,
    badge: badgeText,
    badgeClass: mode === 'live' ? 'badge live' : 'badge demo',
    badgeTone: mode === 'live' ? 'live' : mode === 'demo' ? 'demo' : 'muted',
  }

  const rows = filtered.slice(0, LIST_LIMIT)
  const countText = resultCountCopy({
    shown: filtered.length, total: stats.total, query: query.trim(), unit: '艘', limit: LIST_LIMIT,
  })
  const listRef = useRef(null)

  // 取消选中后焦点必须回到列表行（详情卡卸载会让焦点丢失）
  const clearSelection = () => {
    const row = listRef.current?.querySelector('.quake-row[aria-current="true"]')
    onClear?.()
    if (row) requestAnimationFrame(() => row.focus?.())
  }

  return (
    <PanelFrame
      mode="ship"
      title="🚢 船舶追踪"
      source={source}
      status={panelStatus}
      open={open}
      onToggle={onToggle}
      onRetry={onRetry}
      onEscape={clearSelection}
      revealKey={revealKey}
    >
      {/* 演示模式下错误文案是降级说明,用提示样式 */}
      {error && <div className={mode === 'demo' ? 'notice-tip' : 'error-tip'}>{error}</div>}

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{pending ? COPY.common.placeholder : stats.total}</div>
          <div className="stat-label">在视野船舶</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.countries.length}</div>
          <div className="stat-label">国籍</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.byType.container || 0}</div>
          <div className="stat-label">集装箱船</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.byType.tanker || 0}</div>
          <div className="stat-label">油轮</div>
        </div>
      </div>

      <h3 className="section-title">着色方式</h3>
      <div className="control-row">
        <SegmentedControl
          label="着色方式"
          options={[{ key: 'type', label: '按船型' }, { key: 'country', label: '按国籍' }, { key: 'speed', label: '按航速' }]}
          value={colorBy}
          onChange={(k) => setColorBy(k)}
        />
      </div>

      <h3 className="section-title">船型过滤</h3>
      <div className="control-row wrap" role="group" aria-label="船型过滤">
        {Object.entries(SHIP_TYPE_LABELS).map(([k, l]) => (
          <ToggleChip
            key={k}
            active={visibleTypes[k] !== false}
            label={`${l}（${stats.byType[k] || 0} 艘）`}
            onClick={() => setVisibleTypes((v) => ({ ...v, [k]: v[k] === false }))}
          >
            <span className="flight-dot" style={{ background: `rgb(${SHIP_TYPE_COLORS[k].join(',')})` }} />
            {l} <span className="group-count">{stats.byType[k] || 0}</span>
          </ToggleChip>
        ))}
      </div>

      <h3 className="section-title">国籍过滤（点击筛选，再点取消）</h3>
      <div className="control-row wrap" role="group" aria-label="国籍过滤">
        {stats.countries.map(([country, count]) => (
          <ToggleChip
            key={country}
            className="agency-chip"
            active={visibleCountries.has(country)}
            label={`${country}（${count} 艘）`}
            onClick={() => setVisibleCountries((s) => {
              const n = new Set(s)
              if (n.has(country)) n.delete(country); else n.add(country)
              return n
            })}
          >
            {country} <span className="group-count">{count}</span>
          </ToggleChip>
        ))}
      </div>

      {mode === 'demo' && (
        <>
          <h3 className="section-title">
            ⏱ 模拟速度
            <span className="section-sub clock">
              {simTimeRef?.current ? new Date(simTimeRef.current.time).toISOString().slice(0, 19).replace('T', ' ') + 'Z' : ''}
            </span>
          </h3>
          <div className="control-row">
            <SegmentedControl
              label="模拟速度"
              options={[1, 10, 60, 300].map((s) => ({ key: s, label: `${s}×` }))}
              value={simSpeed}
              onChange={(s) => setSimSpeed(s)}
            />
            <button type="button" className="speed-btn gp-focusable" aria-label="把模拟时间回到当前真实时间" onClick={resetSim}>⏮ 现在</button>
          </div>
        </>
      )}

      <SearchField
        id="gp-search-ship"
        label="搜索船名或 MMSI"
        placeholder="🔍 搜索船名 / MMSI…"
        value={query}
        onChange={setQuery}
        countText={countText}
      />

      {selected ? (
        <div className="detail-card" data-gp-detail role="group" aria-label="选中的船舶详情">
          <div className="detail-head">
            <span className="mag-badge" style={{ background: `rgb(${(SHIP_TYPE_COLORS[selected.type] || SHIP_TYPE_COLORS.other).join(',')})`, minWidth: 'auto', padding: '4px 10px' }}>
              {selected.name}
            </span>
            <span className="detail-place">{SHIP_TYPE_LABELS[selected.type] || '未知'}</span>
            {onClear && (
              <button
                type="button"
                className="gp-detail-close gp-btn-reset gp-focusable"
                aria-label="取消选中这艘船"
                onClick={clearSelection}
              >×</button>
            )}
          </div>
          <div className="flight-detail-grid">
            <div><i>MMSI</i><span className="gp-num">{selected.mmsi}</span></div>
            <div><i>IMO</i><span className="gp-num">{selected.imo || '—'}</span></div>
            <div><i>国籍</i><span className="gp-num">{selected.country}</span></div>
            <div><i>航速</i><span className="gp-num">{selected.speedKnots != null ? `${selected.speedKnots.toFixed(1)} 节` : '—'}</span></div>
            <div><i>航向</i><span className="gp-num">{selected.bearing != null ? `${Math.round(selected.bearing)}°` : '—'}</span></div>
            <div><i>目的港</i><span className="gp-num">{selected.dest || '—'}</span></div>
            <div><i>载重吨</i><span className="gp-num">{selected.dwt ? Math.round(selected.dwt).toLocaleString() : '—'}</span></div>
            <div><i>船长</i><span className="gp-num">{selected.length ? Math.round(selected.length) : '—'}</span> m</div>
            <div><i>位置</i><span className="gp-num">{selected.coord?.[1]?.toFixed(2)}°, {selected.coord?.[0]?.toFixed(2)}°</span></div>
          </div>
        </div>
      ) : (
        <p className="gp-hint">暂未选中船舶。可在下方列表或地图上点选一艘，查看 MMSI、目的港与船型档案。</p>
      )}

      <h3 className="list-title">
        船舶列表
        <span className="section-sub">{countText}</span>
      </h3>
      <div className="quake-list" ref={listRef}>
        {rows.map((s) => (
          <RowButton
            key={s.id}
            className={selected?.id === s.id ? 'quake-row active' : 'quake-row'}
            active={selected?.id === s.id}
            onClick={() => onSelect(s)}
          >
            <span className="flight-dot" style={{ background: `rgb(${(SHIP_TYPE_COLORS[s.type] || SHIP_TYPE_COLORS.other).join(',')})` }} />
            <div className="quake-info">
              <div className="quake-place"><b>{s.name}</b></div>
              <div className="quake-meta">
                {SHIP_TYPE_LABELS[s.type]} · {s.country} · {s.speedKnots != null ? `${s.speedKnots.toFixed(0)}节` : '航速未知'} · → {s.dest || '目的港未知'}
              </div>
            </div>
          </RowButton>
        ))}
        {pending && (
          <div className="empty gp-empty" data-state="loading">
            <span className="gp-empty-art" aria-hidden="true" />
            {COPY.ship.loading}
          </div>
        )}
        {!pending && !filtered.length && (
          <div className="empty gp-empty" data-state="empty">
            <span className="gp-empty-art" aria-hidden="true" />
            {hasFilter ? COPY.ship.empty.noMatch : COPY.ship.empty.list}
          </div>
        )}
      </div>

      <footer className="foot-note">
        {COPY.ship.footnote(source)}
      </footer>
    </PanelFrame>
  )
}

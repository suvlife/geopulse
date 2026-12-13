import { useMemo, useRef, useState } from 'react'
import { altColor } from '../utils/scales.js'
import PanelFrame from './ui/PanelFrame.jsx'
import RowButton from './ui/RowButton.jsx'
import SearchField from './ui/SearchField.jsx'
import {
  STALE_MS, resolveDataStatus, statusCopy, resultCountCopy,
} from '../utils/interaction.js'
import { COPY, badge, emergencyLabel, errorReason, timeAgo } from '../copy.js'

const LIST_LIMIT = 100

export default function FlightPanel({
  flights, selected, onSelect, flightInfo, loading, error, updatedAt, source, now,
  infoLoading = false, status = null, open = true, onToggle = null, onRetry = null, onClear = null,
  revealKey = null,
}) {
  const [query, setQuery] = useState('')
  const q = query.trim().toUpperCase()

  const filtered = useMemo(() => {
    const list = q
      ? flights.filter((f) => f.callsign.toUpperCase().includes(q) || f.reg.toUpperCase().includes(q) || f.type.toUpperCase().includes(q))
      : flights
    return [...list].sort((a, b) => (a.distKm ?? 1e9) - (b.distKm ?? 1e9))
  }, [flights, q])

  const stats = useMemo(() => {
    let highest = null, fastest = null, ground = 0
    for (const f of flights) {
      if (f.onGround) ground++
      if (f.altM != null && (!highest || f.altM > highest.altM)) highest = f
      if (f.speedKmh != null && (!fastest || f.speedKmh > fastest.speedKmh)) fastest = f
    }
    return { highest, fastest, ground }
  }, [flights])

  const sel = flights.find((f) => f.hex === selected)

  const st = status ?? statusCopy(
    resolveDataStatus({
      loading, error, count: flights.length, updatedAt, now, staleMs: STALE_MS.flight,
    }),
    { module: 'flight', error, updatedAt, now },
  )

  // 内容组:从未成功拉取过也视为加载中;徽标与提示文案统一来自 copy.js
  const pending = loading || (!updatedAt && !error && !flights.length)
  const contentState = loading && !flights.length ? 'loading' : error && !flights.length ? 'failed' : 'live'
  const badgeText = badge(contentState === 'live' ? source || COPY.flight.source : COPY.flight.source, COPY.flight.badge[contentState])
  const panelStatus = {
    ...st,
    badge: badgeText,
    badgeClass: contentState === 'live' ? 'badge live' : contentState === 'failed' ? 'badge error' : 'badge demo',
    badgeTone: contentState === 'live' ? 'live' : contentState === 'failed' ? 'error' : 'muted',
  }

  const rows = filtered.slice(0, LIST_LIMIT)
  const countText = resultCountCopy({
    shown: filtered.length, total: flights.length, query: query.trim(), unit: '架', limit: LIST_LIMIT,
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
      mode="flight"
      title="✈️ 实时航班"
      source={source || 'ADS-B'}
      status={panelStatus}
      open={open}
      onToggle={onToggle}
      onRetry={onRetry}
      onEscape={clearSelection}
      revealKey={revealKey}
    >
      {error && (
        <div className="error-tip">
          {(flights.length ? COPY.flight.error.stale : COPY.flight.error.load)(errorReason(error))}
        </div>
      )}

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{pending && !flights.length ? COPY.common.placeholder : flights.length}</div>
          <div className="stat-label">视野内航班</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{stats.ground}</div>
          <div className="stat-label">地面滑行</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.highest ? `${(stats.highest.altM / 1000).toFixed(1)}km` : '—'}</div>
          <div className="stat-label">最高 {stats.highest?.callsign || ''}</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{stats.fastest ? `${stats.fastest.speedKmh}` : '—'}<span className="unit"> km/h</span></div>
          <div className="stat-label">最快 {stats.fastest?.callsign || ''}</div>
        </div>
      </div>

      <SearchField
        id="gp-search-flight"
        label="搜索航班号、注册号或机型"
        placeholder="🔍 搜索航班号 / 注册号 / 机型…"
        value={query}
        onChange={setQuery}
        countText={countText}
      />

      {sel ? (
        <div className="detail-card" data-gp-detail role="group" aria-label="选中的航班详情">
          <div className="detail-head">
            <span className="mag-badge" style={{ background: `rgb(${altColor(sel.altM).join(',')})`, minWidth: 'auto', padding: '4px 10px' }}>
              {sel.callsign}
            </span>
            <span className="detail-place">{sel.type || '未知机型'}{sel.reg ? ` · ${sel.reg}` : ''}</span>
            {onClear && (
              <button
                type="button"
                className="gp-detail-close gp-btn-reset gp-focusable"
                aria-label="取消选中这架航班"
                onClick={clearSelection}
              >×</button>
            )}
          </div>

          {flightInfo?.photo?.src && (
            <div className="plane-photo">
              {/* 没有来源页时只展示图片,不渲染 href="#" 的假链接 */}
              {flightInfo.photo.link ? (
                <a href={flightInfo.photo.link} target="_blank" rel="noreferrer">
                  <img src={flightInfo.photo.src} alt={`${sel.callsign} 飞机照片`} loading="lazy" />
                </a>
              ) : (
                <img src={flightInfo.photo.src} alt={`${sel.callsign} 飞机照片`} loading="lazy" />
              )}
              {flightInfo.photo.photographer && <span className="photo-credit">📷 {flightInfo.photo.photographer} · planespotters.net</span>}
            </div>
          )}

          {flightInfo?.route?.airline && (
            <div className="airline-row">
              <b>{flightInfo.route.airline}</b>
              {flightInfo.route.airlineIata ? ` (${flightInfo.route.airlineIata})` : ''}
              {flightInfo.route.airlineCountry && <span className="airline-country"> · {flightInfo.route.airlineCountry}</span>}
            </div>
          )}

          {flightInfo?.route?.origin && flightInfo?.route?.destination && (
            <div className="route-row">
              <div className="route-airport">
                <div className="route-code">🛫 {flightInfo.route.origin.iata || flightInfo.route.origin.icao}</div>
                <div className="route-city">{flightInfo.route.origin.city}<br />{flightInfo.route.origin.country}</div>
              </div>
              <div className="route-arrow">✈</div>
              <div className="route-airport" style={{ textAlign: 'right' }}>
                <div className="route-code">{flightInfo.route.destination.iata || flightInfo.route.destination.icao} 🛬</div>
                <div className="route-city">{flightInfo.route.destination.city}<br />{flightInfo.route.destination.country}</div>
              </div>
            </div>
          )}
          {flightInfo && !flightInfo.route && (
            <div className="detail-meta">未查询到航线信息（包机/公务机/军机常无公开航线）</div>
          )}
          {!flightInfo && infoLoading && (
            <div className="detail-meta">正在查询航线与照片…</div>
          )}

          {sel.emergency && <div className="error-tip" style={{ marginTop: 8 }}>⚠️ {COPY.flight.emergency.label}：{emergencyLabel(sel.emergency)}</div>}
          <div className="flight-detail-grid">
            <div><i>高度</i><span className="gp-num">{sel.onGround ? '地面' : sel.altM != null ? `${sel.altM} m` : '—'}</span></div>
            <div><i>地速</i><span className="gp-num">{sel.speedKmh != null ? `${sel.speedKmh} km/h` : '—'}</span></div>
            <div><i>航向</i><span className="gp-num">{sel.track != null ? `${Math.round(sel.track)}°` : '—'}</span></div>
            <div><i>垂直速率</i><span className="gp-num">{sel.vrateMs != null ? `${sel.vrateMs > 0 ? '↑' : sel.vrateMs < 0 ? '↓' : ''}${Math.abs(sel.vrateMs)} m/s` : '—'}</span></div>
            <div><i>应答机</i><span className="gp-num">{sel.squawk || '—'}</span></div>
            <div><i>ICAO24</i><span className="gp-num">{sel.hex.toUpperCase()}</span></div>
          </div>
          <div className="detail-meta">位置更新：{timeAgo(sel.time, now)}</div>
        </div>
      ) : (
        <p className="gp-hint">暂未选中航班。可在下方列表或地图上点选一架，查看机型、航线与照片。</p>
      )}

      <h3 className="list-title">
        附近航班（按距离排序，点击追踪）
        <span className="section-sub">{updatedAt ? `${timeAgo(updatedAt, now)}更新 · ` : ''}{countText}</span>
      </h3>
      <div className="quake-list" ref={listRef}>
        {rows.map((f) => (
          <RowButton
            key={f.hex}
            className={selected === f.hex ? 'quake-row active' : 'quake-row'}
            active={selected === f.hex}
            onClick={() => onSelect(f)}
          >
            <span className="flight-dot" style={{ background: `rgb(${altColor(f.onGround ? null : f.altM).join(',')})` }} />
            <div className="quake-info">
              <div className="quake-place">
                <b>{f.callsign}</b>{f.type ? ` · ${f.type}` : ''}{f.reg ? ` · ${f.reg}` : ''}
              </div>
              <div className="quake-meta">
                {f.onGround ? '地面' : f.altM != null ? `${f.altM} m` : '高度未知'}
                {f.speedKmh != null ? ` · ${f.speedKmh} km/h` : ''}
                {f.distKm != null ? ` · 距中心 ${f.distKm} km` : ''}
              </div>
            </div>
          </RowButton>
        ))}
        {pending && !flights.length && (
          <div className="empty gp-empty" data-state="loading">
            <span className="gp-empty-art" aria-hidden="true" />
            {COPY.flight.loading}
          </div>
        )}
        {!pending && !filtered.length && (
          <div className="empty gp-empty" data-state="empty">
            <span className="gp-empty-art" aria-hidden="true" />
            {q ? COPY.flight.empty.noMatch : COPY.flight.empty.list}
          </div>
        )}
      </div>

      <footer className="foot-note">
        {COPY.flight.footnote}
      </footer>
    </PanelFrame>
  )
}

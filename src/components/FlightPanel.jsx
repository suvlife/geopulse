import { useMemo, useState } from 'react'
import { altColor } from '../utils/scales.js'
import { MODULES } from '../content/index.js'
import { COPY, badge, emergencyLabel, errorReason, timeAgo } from '../copy.js'

const { icon } = MODULES.find((m) => m.id === 'flight')

export default function FlightPanel({ flights, selected, onSelect, flightInfo, loading, error, updatedAt, source, now }) {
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

  // 还没有任何数据:加载中(从未成功拉取过也视为加载中) / 加载失败 / 实时
  const pending = loading || (!updatedAt && !error && !flights.length)
  const state = loading && !flights.length ? 'loading' : error && !flights.length ? 'failed' : 'live'
  const badgeText = badge(state === 'live' ? source || COPY.flight.source : COPY.flight.source, COPY.flight.badge[state])

  return (
    <div className="panel">
      <div className="panel-title">
        {icon} {COPY.flight.title}
        <span className={state === 'live' ? 'badge live' : state === 'failed' ? 'badge error' : 'badge demo'}>{badgeText}</span>
      </div>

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

      <input
        className="search-input"
        placeholder="🔍 搜索航班号 / 注册号 / 机型…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {sel && (
        <div className="detail-card">
          <div className="detail-head">
            <span className="mag-badge" style={{ background: `rgb(${altColor(sel.altM).join(',')})`, minWidth: 'auto', padding: '4px 10px' }}>
              {sel.callsign}
            </span>
            <span className="detail-place">{sel.type || '未知机型'}{sel.reg ? ` · ${sel.reg}` : ''}</span>
          </div>

          {flightInfo?.photo?.src && (
            <a href={flightInfo.photo.link || '#'} target="_blank" rel="noreferrer" className="plane-photo">
              <img src={flightInfo.photo.src} alt={sel.callsign} loading="lazy" />
              {flightInfo.photo.photographer && <span className="photo-credit">📷 {flightInfo.photo.photographer} · planespotters.net</span>}
            </a>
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

          {sel.emergency && <div className="error-tip" style={{ marginTop: 8 }}>⚠️ {COPY.flight.emergency.label}：{emergencyLabel(sel.emergency)}</div>}
          <div className="flight-detail-grid">
            <div><i>高度</i>{sel.onGround ? '地面' : sel.altM != null ? `${sel.altM} m` : '—'}</div>
            <div><i>地速</i>{sel.speedKmh != null ? `${sel.speedKmh} km/h` : '—'}</div>
            <div><i>航向</i>{sel.track != null ? `${Math.round(sel.track)}°` : '—'}</div>
            <div><i>垂直速率</i>{sel.vrateMs != null ? `${sel.vrateMs > 0 ? '↑' : sel.vrateMs < 0 ? '↓' : ''}${Math.abs(sel.vrateMs)} m/s` : '—'}</div>
            <div><i>应答机</i>{sel.squawk || '—'}</div>
            <div><i>ICAO24</i>{sel.hex.toUpperCase()}</div>
          </div>
          <div className="detail-meta">位置更新：{timeAgo(sel.time, now)}</div>
        </div>
      )}

      <div className="list-title">
        附近航班（按距离排序，点击追踪）
        <span className="section-sub">{updatedAt ? `${timeAgo(updatedAt, now)}更新` : ''}</span>
      </div>
      <div className="quake-list">
        {filtered.slice(0, 100).map((f) => (
          <div
            key={f.hex}
            className={selected === f.hex ? 'quake-row active' : 'quake-row'}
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
          </div>
        ))}
        {pending && !flights.length && <div className="empty">{COPY.flight.loading}</div>}
        {!pending && !filtered.length && <div className="empty">{q ? COPY.flight.empty.noMatch : COPY.flight.empty.list}</div>}
      </div>

      <div className="foot-note">
        {COPY.flight.footnote}
      </div>
    </div>
  )
}

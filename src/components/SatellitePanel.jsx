import { useEffect, useMemo, useRef, useState } from 'react'
import { GROUP_COLORS, GROUP_LABELS } from '../layers/satelliteGroups.js'
import { getSatPhoto, ORBIT_FALLBACK } from '../data/satPhotos.js'
import PanelFrame from './ui/PanelFrame.jsx'
import RowButton from './ui/RowButton.jsx'
import SearchField from './ui/SearchField.jsx'
import SegmentedControl from './ui/SegmentedControl.jsx'
import ToggleChip from './ui/ToggleChip.jsx'
import {
  resultCountCopy, tleStatusCopy, panelBadge, retryAfterText,
} from '../utils/interaction.js'
import { COPY, errorReason } from '../copy.js'

const SPEED_OPTIONS = [0, 1, 10, 60, 300, 1000]
const LIST_LIMIT = 300

function fmtSimTime(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`
}

export default function SatellitePanel({
  satellites, satinfo, selected, onSelect,
  visibleGroups, setVisibleGroups,
  speed, setTimeSpeed, resetTime, simTimeRef,
  showFootprint, setShowFootprint,
  loading, progress, error, updatedAt, tleAge, tleWarn, tleExpired,
  satcatError = null, satcatRetryAfterS = null,
  status = null, open = true, onToggle = null, onRetry = null, onClear = null,
  revealKey = null,
}) {
  const [query, setQuery] = useState('')
  const [clock, setClock] = useState('')

  // 时钟显示
  useEffect(() => {
    const t = setInterval(() => {
      if (simTimeRef?.current) setClock(fmtSimTime(simTimeRef.current.time))
    }, 1000)
    return () => clearInterval(t)
  }, [simTimeRef])

  const counts = useMemo(() => {
    const c = {}
    for (const s of satellites) c[s.group] = (c[s.group] || 0) + 1
    return c
  }, [satellites])

  const filtered = useMemo(() => {
    const q = query.trim().toUpperCase()
    let list = satellites
    if (q) list = list.filter((s) => s.name.toUpperCase().includes(q) || s.norad === q)
    return list
  }, [satellites, query])

  const photo = selected ? getSatPhoto(selected) : null
  const cat = selected ? satinfo?.get(selected.norad) : null
  const orbitType = selected
    ? ORBIT_FALLBACK.find((o) => selected.alt <= o.maxAlt) || ORBIT_FALLBACK[0]
    : null
  const total = satellites.length
  const ageText = tleAge == null ? null
    : tleAge < 3600e3 ? `${Math.round(tleAge / 60000)} 分钟`
    : tleAge < 86400e3 ? `${(tleAge / 3600e3).toFixed(1)} 小时`
    : `${(tleAge / 86400e3).toFixed(1)} 天`
  // 还没有任何数据:加载中(从未成功拉取过也视为加载中) / 加载失败 / 按星历时效
  const pending = loading || (!updatedAt && !error && !total)
  const loadingEmpty = pending && !total
  const errText = error ? errorReason(error) : null
  // TLE 是构建快照：过期/stale 副本必须说"历史快照"，不能显示"实时"。
  // App 传入的 status 已包含原因码与来源；缺省兜底也走同一契约（旧字段只作为输入）。
  const st = status ?? tleStatusCopy({
    count: total, now: Date.now(), updatedAt, tleAge, loading: pending, error: errText, tleWarn, tleExpired,
  })
  const reasons = Array.isArray(st.reasons) ? st.reasons : []

  const rows = filtered.slice(0, LIST_LIMIT)
  const countText = loadingEmpty ? COPY.common.placeholder : resultCountCopy({
    shown: filtered.length, total, query: query.trim(), unit: '颗', limit: LIST_LIMIT,
  })
  const listRef = useRef(null)

  // 取消选中后焦点必须回到列表行（详情卡卸载会让焦点丢失）
  const clearSelection = () => {
    const row = listRef.current?.querySelector('.quake-row[aria-current="true"]')
    onClear?.()
    if (row) requestAnimationFrame(() => row.focus?.())
  }

  // 徽标以 status.code 为准：只有契约里的 live（ready / refreshing）才允许「实时」；其余一律非实时。
  // 过期星历仍用「已过期」这个更具体的词；旧字段调用同样走 panelBadge，不再自拼 live。
  const expiredWords = {
    snapshot: COPY.satellite.badge.expired,
    'snapshot-updating': COPY.satellite.badge.expired,
    'stale-error': COPY.satellite.badge.expired,
  }
  // 无 status 的旧用法：错误/时效句子放进 StateBlock detail，避免与额外提示重复
  const legacyDetail = status ? null
    : errText ? (total ? COPY.satellite.error.stale(errText) : COPY.satellite.error.load(errText))
      : (!error && tleWarn ? COPY.satellite.degraded.stale(ageText, tleExpired) : null)
  const baseStatus = panelBadge(st, { source: COPY.satellite.source, words: tleExpired ? expiredWords : null })
  // 兜底路径下 detail 已含完整原因：headline 去掉重复的「：原因」，同一原因只出现一次
  const panelStatus = legacyDetail
    ? {
        ...baseStatus,
        detail: legacyDetail,
        headline: errText ? String(baseStatus.headline || '').replace(`：${errText}`, '') : baseStatus.headline,
      }
    : baseStatus

  return (
    <PanelFrame
      mode="satellite"
      title="卫星追踪"
      icon="🛰"
      source={st.sourceLabel || 'CelesTrak'}
      status={panelStatus}
      open={open}
      onToggle={onToggle}
      onRetry={onRetry}
      onEscape={clearSelection}
      revealKey={revealKey}
    >
      {reasons.length > 0 && (
        <details className="gp-reason">
          <summary>状态详情</summary>
          <ul className="gp-reason-list" aria-label="数据状态说明">
            {reasons.map((r) => (
              <li key={r.code} className="gp-reason-item">{r.text}</li>
            ))}
          </ul>
        </details>
      )}

      {loading && progress > 0 && progress < 1 && (
        <div
          className="load-bar"
          role="progressbar"
          aria-label="TLE 加载进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        ><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>
      )}

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{loadingEmpty ? COPY.common.placeholder : total.toLocaleString()}</div>
          <div className="stat-label">在轨目标</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{loadingEmpty ? COPY.common.placeholder : counts.starlink || 0}</div>
          <div className="stat-label">星链</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{loadingEmpty ? COPY.common.placeholder : counts.stations || 0}</div>
          <div className="stat-label">空间站</div>
        </div>
        <div className="stat-card">
          <div className="stat-value small">{loadingEmpty ? COPY.common.placeholder : (counts.gps || 0) + (counts.beidou || 0) + (counts.glonass || 0) + (counts.galileo || 0)}</div>
          <div className="stat-label">导航卫星</div>
        </div>
      </div>

      <h3 className="section-title">
        <span aria-hidden="true">⏱</span> 时间控制
        <span className="section-sub clock" aria-label={`模拟时间 ${clock}`}>{clock}</span>
      </h3>
      <div className="control-row">
        <SegmentedControl
          label="时间流速"
          options={SPEED_OPTIONS.map((s) => ({
            key: s,
            label: s === 0
              ? <><span aria-hidden="true">⏸</span><span className="gp-sr-only">暂停</span></>
              : `${s}×`,
          }))}
          value={speed}
          onChange={(s) => setTimeSpeed(s)}
        />
        <button
          type="button"
          className="speed-btn gp-focusable"
          aria-label="把模拟时间回到当前真实时间"
          onClick={resetTime}
        ><span aria-hidden="true">⏮</span> 现在</button>
      </div>

      <h3 className="section-title">星座分组</h3>
      <div className="group-grid">
        {Object.entries(GROUP_LABELS).map(([key, label]) => (
          <ToggleChip
            key={key}
            className="group-chip"
            active={visibleGroups[key] !== false}
            label={`${label}（${counts[key] || 0} 颗）`}
            style={{ '--c': `rgb(${GROUP_COLORS[key].join(',')})` }}
            onClick={() => setVisibleGroups((g) => ({ ...g, [key]: g[key] === false }))}
          >
            <i className="group-dot" />{label}
            <span className="group-count">{counts[key] || 0}</span>
          </ToggleChip>
        ))}
      </div>

      <div className="control-row wrap" style={{ marginTop: 10 }}>
        <ToggleChip
          active={showFootprint}
          label="选中显示覆盖圈"
          onClick={() => setShowFootprint(!showFootprint)}
        ><span aria-hidden="true">🔵</span> 选中显示覆盖圈</ToggleChip>
      </div>

      <SearchField
        id="gp-search-satellite"
        label="搜索卫星名称或 NORAD ID"
        placeholder="🔍 搜索卫星名称 / NORAD ID（如 ISS、STARLINK-1008）…"
        value={query}
        onChange={setQuery}
        countText={countText}
      />

      {selected ? (
        <div className="detail-card" data-gp-detail tabIndex={-1} role="group" aria-label="选中的卫星详情">
          <div className="detail-head">
            <span
              className="mag-badge"
              style={{
                background: `rgb(${(GROUP_COLORS[selected.group] || GROUP_COLORS.others).join(',')})`,
                minWidth: 'auto', padding: '4px 10px',
              }}
            >
              {selected.name}
            </span>
            <span className="detail-place">{GROUP_LABELS[selected.group]}</span>
            {onClear && (
              <button
                type="button"
                className="gp-detail-close gp-btn-reset gp-focusable"
                aria-label="取消选中这颗卫星"
                onClick={clearSelection}
              >×</button>
            )}
          </div>

          {photo && (
            <div className="plane-photo">
              <img src={photo.src} alt={`${selected.name} 卫星照片`} loading="lazy" />
              <span className="photo-credit">📷 {photo.credit}</span>
            </div>
          )}

          <div className="flight-detail-grid">
            <div><i>经度</i><span className="gp-num">{selected.lon.toFixed(2)}°</span></div>
            <div><i>纬度</i><span className="gp-num">{selected.lat.toFixed(2)}°</span></div>
            <div><i>高度</i><span className="gp-num">{(selected.alt / 1000).toFixed(0)}</span> km</div>
            <div><i>NORAD ID</i><span className="gp-num">{selected.norad}</span></div>
            <div><i>轨道速度</i>~<span className="gp-num">{(Math.sqrt(398600 / (6371 + selected.alt / 1000)) * 3600).toFixed(0)}</span> km/h</div>
            <div><i>轨道类型</i><span className="gp-num" style={{ color: orbitType?.color }}>{orbitType?.label}</span></div>
          </div>

          {cat && (
            <div className="satcat-box">
              <h3 className="section-title" style={{ margin: '10px 0 6px' }}><span aria-hidden="true">📋</span> 档案（SATCAT）</h3>
              <div className="flight-detail-grid">
                {cat.owner && <div><i>所属</i><span className="gp-num">{cat.owner}</span></div>}
                {cat.launch && <div><i>发射日期</i><span className="gp-num">{cat.launch}</span></div>}
                {cat.period && <div><i>轨道周期</i><span className="gp-num">{cat.period.toFixed(1)}</span> min</div>}
                {cat.inclination && <div><i>倾角</i><span className="gp-num">{cat.inclination.toFixed(1)}°</span></div>}
                {cat.apogee && <div><i>远地点</i><span className="gp-num">{cat.apogee.toFixed(0)}</span> km</div>}
                {cat.perigee && <div><i>近地点</i><span className="gp-num">{cat.perigee.toFixed(0)}</span> km</div>}
              </div>
            </div>
          )}
          {!cat && satcatError && (
            <div className="satcat-box" role="status">
              <h3 className="section-title" style={{ margin: '10px 0 6px' }}><span aria-hidden="true">📋</span> 档案（SATCAT）</h3>
              <p className="detail-meta">
                {COPY.satellite.satcat.failed(errorReason(satcatError), retryAfterText(satcatRetryAfterS))}
              </p>
            </div>
          )}

          <a
            className="detail-link"
            href={`https://www.n2yo.com/satellite/?s=${selected.norad}`}
            target="_blank"
            rel="noreferrer"
          >N2YO 详情页 ↗</a>
        </div>
      ) : (
        <p className="gp-hint">暂未选中卫星。可在下方列表或 3D 地球上点选一颗，查看轨道、照片与档案。</p>
      )}

      <h3 className="list-title">
        卫星列表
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
            <span className="flight-dot" style={{ background: `rgb(${(GROUP_COLORS[s.group] || GROUP_COLORS.others).join(',')})` }} />
            <div className="quake-info">
              <div className="quake-place">{s.name}</div>
              <div className="quake-meta">
                NORAD {s.norad} · {(s.alt / 1000).toFixed(0)} km · {GROUP_LABELS[s.group]}
              </div>
            </div>
          </RowButton>
        ))}
        {pending && !total && (
          <div className="empty gp-empty" data-state="loading">
            <span className="gp-empty-art" aria-hidden="true" />
            {COPY.satellite.loading}
          </div>
        )}
        {!pending && !filtered.length && (
          <div className="empty gp-empty" data-state="empty">
            <span className="gp-empty-art" aria-hidden="true" />
            {query.trim() ? COPY.satellite.empty.noMatch : COPY.satellite.empty.list}
          </div>
        )}
      </div>

      <footer className="foot-note">
        {COPY.satellite.footnote}
      </footer>
    </PanelFrame>
  )
}

import { useMemo } from 'react'
import { TY_CATS, catColor, AGENCY_COLORS, AGENCY_NAMES } from '../utils/scales.js'
import { cityImpact, fmtCountdown, fmtTime } from '../utils/geo.js'
import { CITIES } from '../data/sampleTyphoon.js'
import { MODULES } from '../content/index.js'
import { COPY, badge, errorReason } from '../copy.js'

const { icon } = MODULES.find((m) => m.id === 'typhoon')

const GUIDES = [
  { icon: '🏠', title: '居家防护', tips: ['关紧门窗，加固易被吹动的搭建物', '阳台花盆、杂物移入室内', '储备 3 天饮用水、食品、照明和充电宝'] },
  { icon: '🚗', title: '出行安全', tips: ['台风登陆前后避免外出', '远离广告牌、临时建筑、大树和电线杆', '不要在低洼地带、地下车库停留'] },
  { icon: '⚡', title: '断电断网', tips: ['提前给设备充满电', '记下当地应急电话', '收藏离线地图与本页面（支持缓存）'] },
]

export default function TyphoonPanel({
  typhoons, activeId, setActiveId, typhoon,
  timeIdx, setTimeIdx, playing, setPlaying, speed, setSpeed,
  agencies, setAgencies, source, error, now,
}) {
  // 双保险:即便上层传入的下标越界(切换台风瞬间),也不让整页崩溃
  const idx = typhoon ? Math.min(Math.max(timeIdx, 0), typhoon.track.length - 1) : 0
  const current = typhoon?.track[idx]
  const isLatest = typhoon && idx === typhoon.track.length - 1

  const impacts = useMemo(() => {
    if (!typhoon) return []
    const fc = typhoon.forecasts.CMA || Object.values(typhoon.forecasts)[0] || []
    const track = [...typhoon.track.slice(-1), ...fc]
    return CITIES.map((c) => ({ city: c, hit: cityImpact(track, c, 320) }))
      .filter((x) => x.hit)
      .sort((a, b) => a.hit.time - b.hit.time)
  }, [typhoon])

  // 数据状态:实时 / 已停编 / 演示数据 / 加载中
  const state = source === 'live' ? 'live' : source === 'history' ? 'history' : source === 'sample' ? 'demo' : 'loading'
  const badgeText = badge(COPY.typhoon.source, COPY.typhoon.badge[state])

  if (!typhoon || !current) return (
    <div className="panel">
      <div className="panel-title">
        {icon} {COPY.typhoon.title}
        <span className="badge demo">{badgeText}</span>
      </div>
      <div className="empty">{COPY.typhoon.loading}</div>
    </div>
  )

  const cat = TY_CATS[current.cat] || TY_CATS.TD

  return (
    <div className="panel">
      <div className="panel-title">
        {icon} {COPY.typhoon.title}
        <span className={state === 'live' ? 'badge live' : 'badge demo'}>{badgeText}</span>
      </div>

      {error && (
        <div className={source === 'sample' ? 'notice-tip' : 'error-tip'}>
          {source === 'sample'
            ? COPY.typhoon.degraded.demo(errorReason(error))
            : COPY.typhoon.error.stale(errorReason(error))}
        </div>
      )}

      {typhoons.length > 1 && (
        <div className="control-row">
          <div className="seg">
            {typhoons.map((t) => (
              <button key={t.id} className={t.id === activeId ? 'seg-btn active' : 'seg-btn'} onClick={() => setActiveId(t.id)}>
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="ty-head">
        <div className="ty-name">
          {typhoon.name} <span className="ty-en">{typhoon.enname} · 第 {typhoon.no || '—'} 号</span>
        </div>
        <span className="cat-badge" style={{ background: `rgb(${catColor(current.cat).join(',')})` }}>
          {cat.label}
        </span>
      </div>

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-value">{current.wind}<span className="unit"> m/s</span></div>
          <div className="stat-label">中心风速</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{current.pressure ?? '—'}<span className="unit"> hPa</span></div>
          <div className="stat-label">中心气压</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{current.power ?? '—'}<span className="unit"> 级</span></div>
          <div className="stat-label">风力等级</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{current.moveSpeed ?? '—'}<span className="unit"> km/h</span></div>
          <div className="stat-label">移速 {current.moveDir && `· ${current.moveDir}`}</div>
        </div>
      </div>

      <div className="section-title">⏱ 路径回放 <span className="section-sub">{fmtTime(current.time)}</span></div>
      <div className="playback">
        <button className="play-btn" onClick={() => {
          if (isLatest && !playing) setTimeIdx(0)
          setPlaying(!playing)
        }}>
          {playing ? '⏸' : '▶'}
        </button>
        <input
          type="range" min="0" max={typhoon.track.length - 1} value={idx}
          onChange={(e) => { setPlaying(false); setTimeIdx(+e.target.value) }}
        />
        <button className="speed-btn" onClick={() => setSpeed(speed >= 4 ? 1 : speed * 2)}>{speed}x</button>
      </div>
      {!isLatest && (
        <button className="toggle-btn" style={{ width: '100%' }} onClick={() => { setPlaying(false); setTimeIdx(typhoon.track.length - 1) }}>
          ⏭ 回到最新位置（显示预报）
        </button>
      )}

      {isLatest && (
        <>
          <div className="section-title">🛰 预报机构对比</div>
          <div className="agency-row">
            {Object.keys(typhoon.forecasts).map((a) => (
              <button
                key={a}
                className={agencies[a] !== false ? 'agency-chip active' : 'agency-chip'}
                style={{ '--c': `rgb(${(AGENCY_COLORS[a] || [200, 200, 200]).join(',')})` }}
                onClick={() => setAgencies((s) => ({ ...s, [a]: s[a] === false }))}
              >
                <span className="agency-dot" />{AGENCY_NAMES[a] || a}
              </button>
            ))}
          </div>
        </>
      )}

      <div className="section-title">🏙 城市波及倒计时 <span className="section-sub">距路径 320km 内</span></div>
      <div className="impact-list">
        {impacts.length === 0 && <div className="empty">{COPY.typhoon.empty.impacts}</div>}
        {impacts.map(({ city, hit }) => (
          <div key={city.name} className="impact-row">
            <span className="impact-city">{city.name}</span>
            <span className="impact-dist">最近 {hit.dist.toFixed(0)} km</span>
            <span className={hit.time - now <= 0 ? 'impact-eta hit' : 'impact-eta'}>
              {fmtCountdown(hit.time - now)}
            </span>
          </div>
        ))}
      </div>

      <div className="section-title">🧰 应急指南</div>
      {GUIDES.map((g) => (
        <details key={g.title} className="guide">
          <summary>{g.icon} {g.title}</summary>
          <ul>{g.tips.map((t) => <li key={t}>{t}</li>)}</ul>
        </details>
      ))}

      <div className="foot-note">
        {COPY.typhoon.footnote}
      </div>
    </div>
  )
}

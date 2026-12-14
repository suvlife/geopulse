import { useMemo } from 'react'
import { TY_CATS, catColor, AGENCY_COLORS, AGENCY_NAMES } from '../utils/scales.js'
import { cityImpact, fmtCountdown, fmtTime } from '../utils/geo.js'
import { CITIES } from '../data/sampleTyphoon.js'
import PanelFrame from './ui/PanelFrame.jsx'
import SegmentedControl from './ui/SegmentedControl.jsx'
import ToggleChip from './ui/ToggleChip.jsx'
import { STALE_MS, resolveDataStatus, statusCopy, cycleValue, panelBadge } from '../utils/interaction.js'
import { COPY, errorReason } from '../copy.js'

// 台风的兜底/回看两种来源在状态契约里都落在 warn 类：
// 演示数据 / 已停编是台风自己的叫法，徽标词只在这里覆盖。
const TY_BADGE_WORDS = {
  degraded: COPY.typhoon.badge.demo,
  snapshot: COPY.typhoon.badge.history,
}

const GUIDES = [
  { icon: '🏠', title: '居家防护', tips: ['关紧门窗，加固易被吹动的搭建物', '阳台花盆、杂物移入室内', '储备 3 天饮用水、食品、照明和充电宝'] },
  { icon: '🚗', title: '出行安全', tips: ['台风登陆前后避免外出', '远离广告牌、临时建筑、大树和电线杆', '不要在低洼地带、地下车库停留'] },
  { icon: '⚡', title: '断电断网', tips: ['提前给设备充满电', '记下当地应急电话', '收藏离线地图与本页面（支持缓存）'] },
]

const SPEEDS = [1, 2, 4]

export default function TyphoonPanel({
  typhoons, activeId, setActiveId, typhoon,
  timeIdx, setTimeIdx, playing, setPlaying, speed, setSpeed,
  agencies, setAgencies, source, origin = null, noActive = null,
  currentYearOk = null, originMeta = null, error, now,
  updatedAt = null, status = null, open = true, onToggle = null, onRetry = null,
  retryAfterS = null,
  revealKey = null,
}) {
  // 双保险:即便上层传入的下标越界(切换台风瞬间),也不让整页崩溃
  const idx = typhoon ? Math.min(Math.max(timeIdx, 0), typhoon.track.length - 1) : 0
  const current = typhoon?.track[idx]
  const isLatest = typhoon && idx === typhoon.track.length - 1
  // 与 App 的 typhoon status 同一口径:只有当年列表已成功核实(origin.currentYearOk === true)
  // 才可断言“当前无活跃台风”;兜底调用也接收同一字段。
  const effectiveNoActive = noActive === true
    || (noActive == null && (
      currentYearOk === true
      || originMeta?.currentYearOk === true
      || (origin && typeof origin === 'object' && origin.currentYearOk === true)
    ))
  const displayOrigin = typeof origin === 'string' ? origin : null

  const st = status ?? statusCopy(
    resolveDataStatus({
      loading: source === 'loading',
      error,
      count: typhoons?.length || 0,
      updatedAt,
      now,
      staleMs: STALE_MS.typhoon,
      demo: source === 'sample',
      snapshot: source === 'history',
    }),
    {
      module: 'typhoon', error: error ? errorReason(error) : null,
      updatedAt, now, retryAfterS, noActive: effectiveNoActive,
    },
  )
  // 徽标统一由 status.code 派生（实时 / 已停编 / 演示数据 / 加载中 / 非实时）
  const panelStatus = panelBadge(st, { words: TY_BADGE_WORDS })

  const impacts = useMemo(() => {
    if (!typhoon) return []
    const fc = typhoon.forecasts.CMA || Object.values(typhoon.forecasts)[0] || []
    const track = [...typhoon.track.slice(-1), ...fc]
    return CITIES.map((c) => ({ city: c, hit: cityImpact(track, c, 320) }))
      .filter((x) => x.hit)
      .sort((a, b) => a.hit.time - b.hit.time)
  }, [typhoon])

  if (!typhoon || !current) {
    return (
      <PanelFrame
        mode="typhoon"
        title="台风追踪"
        icon="🌀"
        source={displayOrigin}
        status={panelStatus}
        open={open}
        onToggle={onToggle}
        onRetry={onRetry}
        revealKey={revealKey}
      >
        {st.code === 'loading' && (
          <div className="empty gp-empty" data-state="loading">
            <span className="gp-empty-art" aria-hidden="true" />
            {COPY.typhoon.loading}
          </div>
        )}
        {st.code !== 'loading' && st.code !== 'error' && (
          <p className="gp-hint">当前没有可展示的台风路径，可稍后刷新。</p>
        )}
      </PanelFrame>
    )
  }

  const cat = TY_CATS[current.cat] || TY_CATS.TD

  return (
    <PanelFrame
      mode="typhoon"
      title="台风追踪"
      icon="🌀"
      source={displayOrigin}
      status={panelStatus}
      open={open}
      onToggle={onToggle}
      onRetry={onRetry}
      revealKey={revealKey}
    >
      {typhoons.length > 1 && (
        <div className="control-row">
          <SegmentedControl
            label="选择台风"
            options={typhoons.map((t) => ({ key: t.id, label: t.name }))}
            value={activeId}
            onChange={(id) => setActiveId(id)}
          />
        </div>
      )}

      <div className="ty-head">
        <h3 className="ty-name">
          {typhoon.name} <span className="ty-en">{typhoon.enname} · 第 {typhoon.no || '—'} 号</span>
        </h3>
        <span className="cat-badge" style={{ background: `rgb(${catColor(current.cat).join(',')})` }}>
          {cat.label}
        </span>
      </div>

      {/* 点选路径点后，台风面板里「当前观测点」的读数就是要展示的详情 */}
      <div className="stat-grid" data-gp-detail tabIndex={-1} role="group" aria-label="当前台风观测点详情">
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

      <h3 className="section-title"><span aria-hidden="true">⏱</span> 路径回放 <span className="section-sub">{fmtTime(current.time)}</span></h3>
      <div className="playback">
        <button
          type="button"
          className="play-btn gp-focusable"
          aria-pressed={playing}
          aria-label={playing ? '暂停路径回放' : '播放路径回放'}
          onClick={() => {
            if (isLatest && !playing) setTimeIdx(0)
            setPlaying(!playing)
          }}
        >
          {playing ? <span aria-hidden="true">⏸</span> : <span aria-hidden="true">▶</span>}
        </button>
        <input
          type="range" min="0" max={typhoon.track.length - 1} value={idx}
          aria-label="路径回放时间轴"
          aria-valuetext={`${fmtTime(current.time)}（第 ${idx + 1} / ${typhoon.track.length} 个观测点）`}
          onChange={(e) => { setPlaying(false); setTimeIdx(+e.target.value) }}
        />
        <button
          type="button"
          className="speed-btn gp-focusable"
          aria-label={`回放速度 ${speed} 倍，点击切换到 ${cycleValue(SPEEDS, speed)} 倍`}
          onClick={() => setSpeed(cycleValue(SPEEDS, speed))}
        >{speed}x</button>
      </div>
      {!isLatest && (
        <button
          type="button"
          className="toggle-btn gp-focusable"
          style={{ width: '100%' }}
          aria-label="回到最新位置并显示预报"
          onClick={() => { setPlaying(false); setTimeIdx(typhoon.track.length - 1) }}
        >
          <span aria-hidden="true">⏭</span> 回到最新位置（显示预报）
        </button>
      )}
      {!isLatest && (
        <p className="gp-hint">当前显示的是历史时刻的观测位置，不是最新位置。</p>
      )}

      {isLatest && (
        <>
          <h3 className="section-title"><span aria-hidden="true">🛰</span> 预报机构对比</h3>
          <div className="agency-row">
            {Object.keys(typhoon.forecasts).map((a) => (
              <ToggleChip
                key={a}
                className="agency-chip"
                active={agencies[a] !== false}
                label={`${AGENCY_NAMES[a] || a} 预报线`}
                style={{ '--c': `rgb(${(AGENCY_COLORS[a] || [200, 200, 200]).join(',')})` }}
                onClick={() => setAgencies((s) => ({ ...s, [a]: s[a] === false }))}
              >
                <span className="agency-dot" />{AGENCY_NAMES[a] || a}
              </ToggleChip>
            ))}
          </div>
        </>
      )}

      <h3 className="section-title"><span aria-hidden="true">🏙</span> 城市波及倒计时 <span className="section-sub">距路径 320km 内</span></h3>
      <div className="impact-list">
        {impacts.length === 0 && (
          <div className="empty gp-empty" data-state="empty">
            <span className="gp-empty-art" aria-hidden="true" />
            {COPY.typhoon.empty.impacts}
          </div>
        )}
        {impacts.map(({ city, hit }) => (
          <div key={city.name} className="impact-row">
            <span className="impact-city">{city.name}</span>
            <span className="impact-dist">最近 <span className="gp-num">{hit.dist.toFixed(0)}</span> km</span>
            <span className={hit.time - now <= 0 ? 'impact-eta hit' : 'impact-eta'}>
              {fmtCountdown(hit.time - now)}
            </span>
          </div>
        ))}
      </div>

      <h3 className="section-title"><span aria-hidden="true">🧰</span> 应急指南</h3>
      {GUIDES.map((g) => (
        <details key={g.title} className="guide">
          <summary><span aria-hidden="true">{g.icon}</span> {g.title}</summary>
          <ul>{g.tips.map((t) => <li key={t}>{t}</li>)}</ul>
        </details>
      ))}

      <footer className="foot-note">
        {COPY.typhoon.footnote}
      </footer>
    </PanelFrame>
  )
}

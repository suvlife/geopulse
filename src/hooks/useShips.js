import { useCallback, useEffect, useRef, useState } from 'react'
import { generateShips, advanceShips } from '../utils/shipSim.js'
import { mmsiCountry } from '../data/shipData.js'
import { COPY } from '../copy.js'
import { shipRetryDelayMs, SHIP_RETRY_LIMIT } from './shipBackoff.js'

// 数据模式:'demo'(模拟航道演示) | 'live'(真实 AIS,经 Worker 代理)
// aisstream 免费账号禁止浏览器直连/在客户端保存 Key;
// Worker 的 Durable Object 复用一条上游连接,Key 只存在于 Worker secret
const AIS_WS_URL = 'wss://geopulse-api.guofeng.me/ais'
const MAX_SHIPS = 4000
const STALE_MS = 30 * 60e3
// 浏览器 WebSocket 握手超时:若连接长期停在 CONNECTING,永远等不到 onopen/onclose 和
// 30s 无消息 watchdog,必须独立超时并进入现有重连流程(sources.js 登记同一数值)。
export const SHIP_CONNECT_TIMEOUT_MS = 10000
const DECODER = new TextDecoder() // 每条消息复用,避免高频分配
const POS_TYPES = new Set(['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport'])
// AIS UserID/MMSI 只接受有限正数原始值:拒绝 true/[123]/"123" 等可被隐式转成数字的异常值
const isValidUserId = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
const MAX_PENDING_STATIC = 3000

// AIS 文本字段常用 '@' 填充,需要去掉
export function nameClean(s) {
  return String(s || '').replace(/@/g, '').trim()
}

// 把静态字段合并进船舶对象;空字段不覆盖已有值
function applyStatic(ship, st) {
  if (!st) return
  if (st.name) ship.name = st.name
  if (st.type && st.type !== 'other') ship.type = st.type
  if (st.dest) ship.dest = st.dest
  if (st.imo) ship.imo = st.imo
  if (st.callsign) ship.callsign = st.callsign
  if (st.length) ship.length = st.length
  if (st.country) ship.country = st.country
}

// AIS 船型码 → 我们的船型分类(AIS 标准:70-79 货船,80-89 油轮,60-69 客船,30 渔船)
// 集装箱船 AIS 用 70-79,但 aisstream MetaData.ShipType 常缺失,此时从 ShipStaticData.Type 补
export function aisShipType(code) {
  const c = Number(code)
  if (c >= 80 && c < 90) return 'tanker'
  if (c >= 70 && c < 80) return 'cargo'
  if (c >= 60 && c < 70) return 'passenger'
  if (c === 30) return 'fishing'
  if (c === 31 || c === 32 || c === 52 || c === 53) return 'tug'
  if (c >= 40 && c < 50) return 'other' // 高速船
  if (c === 50 || c === 51) return 'other' // 引航船/搜救船
  if (c >= 33 && c < 37) return 'other' // 疏浚/军用
  return 'other' // 未知(等 ShipStaticData 补全,不要猜成货船)
}

// 浏览器侧 AIS 流控制器:独立于 React,便于用假 WebSocket 在 node 中验证握手超时/重连状态机。
export function createShipStream({
  shipsRef,
  pendingStaticRef,
  rememberStatic,
  sendViewport,
  initDemo,
  setMode,
  setError,
  setShips,
  wsRef,
  WebSocketImpl = WebSocket,
  connectTimeoutMs = SHIP_CONNECT_TIMEOUT_MS,
}) {
  const ctrl = { stopped: false, retryTimer: null, connectTimer: null, msgTimer: null, ws: null }
  const retryRef = { current: 0 }

  const connect = () => {
    if (ctrl.stopped) return
    if (ctrl.ws && (ctrl.ws.readyState === WebSocketImpl.OPEN || ctrl.ws.readyState === WebSocketImpl.CONNECTING)) return
    clearTimeout(ctrl.retryTimer)
    ctrl.retryTimer = null
    clearTimeout(ctrl.msgTimer)
    ctrl.msgTimer = null
    clearTimeout(ctrl.connectTimer)
    ctrl.connectTimer = null
    setMode('connecting')
    setError(null)
    try {
      ctrl.ws = new WebSocketImpl(AIS_WS_URL)
    } catch (e) {
      setError(COPY.ship.degraded.demo(COPY.ship.degraded.reasons.unsupported))
      initDemo()
      return
    }
    wsRef.current = ctrl.ws
    const ws = ctrl.ws
    let closeHandled = false
    let noData = false

    ws.onopen = () => {
      // 旧 socket 迟到事件不得影响新连接/新 timer
      if (ctrl.stopped || ctrl.ws !== ws) return
      clearTimeout(ctrl.connectTimer)
      ctrl.connectTimer = null
      // 握手成功 ≠ 有数据:DO 在上游 Key 失效时也会先完成握手。
      // 所以重连计数只在收到第一条消息时清零,否则 watchdog 关闭 → 重连 onopen 清零
      // → retryRef 永远到不了 6,演示数据兜底不可达。
      armWatchdog()
      sendViewport(ws)
      // 订阅由 Worker 的 DO 统一发往 aisstream,客户端无需(也没有)API Key
      if (shipsRef.current.size === 0 || ![...shipsRef.current.values()].some((s) => s.live)) {
        shipsRef.current = new Map()
      }
    }

    let gotData = false
    let justLive = false
    const syncShips = () => {
      if (typeof setShips === 'function') setShips([...shipsRef.current.values()])
    }
    const markLive = () => {
      if (gotData) return
      gotData = true
      justLive = true
      retryRef.current = 0
      setMode('live')
      setError(null)
      // demo → live 恢复:立即清掉 React 里的旧演示船,避免 mode=live + 演示船同屏
      syncShips()
    }

    ws.binaryType = 'arraybuffer' // aisstream 发二进制消息
    // 上游可能“连上了但没有数据”(Key 失效/上游断流):30s 无消息就主动重连,
    // 否则客户端会一直挂着空地图,永远走不到演示数据兜底。每条消息后重新计时
    const armWatchdog = () => {
      clearTimeout(ctrl.msgTimer)
      ctrl.msgTimer = setTimeout(() => {
        if (ctrl.stopped || ctrl.ws !== ws || closeHandled) return
        noData = true // 关闭原因:30s 内没有收到上游消息
        try { ws.close() } catch {}
        // 幂等兜底:close() 被挂起/未派发 close 事件时也立即收尾进入既有重连流程;
        // 若真实 onclose 已/稍后到达,由 closeHandled 保证不会双重重连或重复定时器。
        if (typeof ws.onclose === 'function') ws.onclose()
      }, 30000)
    }
    ws.onmessage = async (e) => {
      try {
        if (ctrl.stopped || ctrl.ws !== ws) return
        // aisstream 消息是二进制(Blob/ArrayBuffer),需转文本;复用同一个 decoder
        let text
        if (typeof e.data === 'string') {
          text = e.data
        } else if (e.data instanceof ArrayBuffer) {
          text = DECODER.decode(e.data)
        } else if (e.data instanceof Blob) {
          text = await e.data.text()
        } else {
          text = String(e.data)
        }
        if (ctrl.stopped || ctrl.ws !== ws) return
        const msg = JSON.parse(text)
        const type = msg?.MessageType
        const body = type ? msg.Message?.[type] : null
        // A-10:上游 error 帧/缺 MessageType/未知类型/结构不完整/非法位置的帧
        // 一律不得刷新 watchdog、不得 markLive()/清零重连计数;
        // 连续无效帧由 watchdog + 重连退避最终切演示数据。
        if (msg?.error != null || body?.error != null) return
        if (!type || !body || typeof body !== 'object') return
        if (POS_TYPES.has(type)) {
          const pr = msg.Message?.[type]
          if (!pr || !isValidUserId(pr.UserID)) return
          const meta = msg.MetaData || {}
          const mmsi = String(pr.UserID)
          // AIS 的“不可用”哨兵值(纬度 91 / 经度 181)以及 (0,0) 不能上图
          if (!Number.isFinite(pr.Latitude) || !Number.isFinite(pr.Longitude)) return
          if (Math.abs(pr.Latitude) > 90 || Math.abs(pr.Longitude) > 180) return
          if (pr.Latitude === 0 && pr.Longitude === 0) return
          // 通过结构 / MMSI / 坐标校验后才是有效 AIS 消息(容量上限不影响存活性)
          armWatchdog()
          markLive()
          if (!shipsRef.current.has(mmsi) && shipsRef.current.size >= MAX_SHIPS) return
          const existing = shipsRef.current.get(mmsi)
          const pending = pendingStaticRef.current.get(mmsi)
          const ship = existing || {
            id: mmsi, mmsi: pr.UserID,
            name: nameClean(meta.ShipName) || pending?.name || `Vessel ${mmsi}`,
            type: pending?.type || aisShipType(meta.ShipType),
            country: mmsiCountry(pr.UserID),
            live: true,
          }
          // 静态消息可能先于位置到达:位置到达时补上船名/船型/目的港
          if (pending) {
            applyStatic(ship, pending)
            pendingStaticRef.current.delete(mmsi)
          }
          ship.coord = [pr.Longitude, pr.Latitude]
          ship.lat = pr.Latitude
          ship.lon = pr.Longitude
          // 哨兵值:COG=3600、HDG=511 表示不可用,SOG=1023 表示不可用
          const cog = Number(pr.Cog)
          const hdg = Number(pr.TrueHeading)
          const sog = Number(pr.Sog)
          ship.bearing = (Number.isFinite(cog) && cog < 360) ? cog
            : (Number.isFinite(hdg) && hdg < 360) ? hdg
              : ship.bearing ?? null
          ship.speedKnots = (Number.isFinite(sog) && sog < 1023) ? sog : ship.speedKnots ?? null
          ship.live = true
          ship.lastSeen = Date.now()
          if (!existing) shipsRef.current.set(mmsi, ship)
        } else if (type === 'ShipStaticData') {
          const sd = msg.Message?.ShipStaticData
          if (!sd || !isValidUserId(sd.UserID)) return
          armWatchdog()
          markLive()
          const mmsi = String(sd.UserID)
          const st = {
            name: nameClean(sd.Name) || undefined,
            type: sd.Type ? aisShipType(sd.Type) : undefined,
            dest: nameClean(sd.Destination) || undefined,
            imo: sd.ImoNumber || undefined,
            callsign: nameClean(sd.CallSign) || undefined,
            length: sd.Dimension ? (sd.Dimension.A || 0) + (sd.Dimension.B || 0) || undefined : undefined,
            country: mmsiCountry(sd.UserID),
          }
          const existing = shipsRef.current.get(mmsi)
          if (existing) applyStatic(existing, st)
          else rememberStatic(mmsi, st)
        } else if (type === 'StaticDataReport') {
          // Class B 静态信息分 A/B 两包:A 包船名,B 包呼号/船型/尺寸
          const sd = msg.Message?.StaticDataReport
          if (!sd || !isValidUserId(sd.UserID)) return
          armWatchdog()
          markLive()
          const mmsi = String(sd.UserID)
          const st = {}
          if (sd.ReportA) st.name = nameClean(sd.ReportA.Name) || undefined
          if (sd.ReportB) {
            st.callsign = nameClean(sd.ReportB.CallSign) || undefined
            if (sd.ReportB.ShipType) st.type = aisShipType(sd.ReportB.ShipType)
            if (sd.ReportB.Dimension) {
              st.length = (sd.ReportB.Dimension.A || 0) + (sd.ReportB.Dimension.B || 0) || undefined
            }
          }
          const existing = shipsRef.current.get(mmsi)
          if (existing) applyStatic(existing, st)
          else rememberStatic(mmsi, st)
        }
        if (justLive) {
          justLive = false
          syncShips()
        }
      } catch { /* 单条消息解析失败忽略 */ }
    }

    ws.onerror = () => {}
    // 首次约 3s、每次 ×1.5、最长约 22.8s(与 sources/HelpPanel 同一常量来源);
    // 降级文案由 copy.js 生成,面板按 mode 用提示样式展示。
    ws.onclose = () => {
      if (closeHandled) return
      closeHandled = true
      const current = ctrl.ws === ws
      if (current) {
        ctrl.ws = null
        clearTimeout(ctrl.connectTimer)
        ctrl.connectTimer = null
        clearTimeout(ctrl.msgTimer)
        ctrl.msgTimer = null
      }
      if (wsRef.current === ws) wsRef.current = null
      if (ctrl.stopped || !current) return
      retryRef.current++
      const delay = shipRetryDelayMs(retryRef.current)
      if (retryRef.current > SHIP_RETRY_LIMIT) {
        setError(COPY.ship.degraded.demo(COPY.ship.degraded.reasons.retries))
        initDemo()
        return
      }
      setError(COPY.ship.error.reconnecting({ seconds: Math.round(delay / 1000), attempt: retryRef.current, noData }))
      ctrl.retryTimer = setTimeout(connect, delay)
    }

    // 握手超时:关闭当前 CONNECTING socket,并直接驱动幂等的 onclose,
    // 即使 close 事件晚到或不触发也能可靠进入现有重连流程(不会双重递增 retry/双重 schedule)。
    ctrl.connectTimer = setTimeout(() => {
      if (ctrl.stopped || ctrl.ws !== ws || closeHandled) return
      ctrl.connectTimer = null
      try { ws.close() } catch {}
      ws.onclose()
    }, connectTimeoutMs)
  }

  const stop = () => {
    ctrl.stopped = true
    clearTimeout(ctrl.retryTimer)
    ctrl.retryTimer = null
    clearTimeout(ctrl.msgTimer)
    ctrl.msgTimer = null
    clearTimeout(ctrl.connectTimer)
    ctrl.connectTimer = null
    const ws = ctrl.ws
    if (ws && wsRef.current === ws) wsRef.current = null
    try { ws?.close() } catch {}
  }

  const reconnect = () => {
    retryRef.current = 0
    ctrl.stopped = false
    connect()
  }

  const refresh = () => {
    retryRef.current = 0
    clearTimeout(ctrl.connectTimer)
    ctrl.connectTimer = null
    const ws = wsRef.current || ctrl.ws
    if (ws && (ws.readyState === WebSocketImpl.OPEN || ws.readyState === WebSocketImpl.CONNECTING)) {
      try { ws.close() } catch {}
      if (typeof ws.onclose === 'function') ws.onclose()
      return
    }
    reconnect()
  }

  return { ctrl, retryRef, connect, start: () => { ctrl.stopped = false; connect() }, stop, reconnect, refresh }
}

export function useShips(enabled, bbox = null) {
  const [ships, setShips] = useState([])
  const [mode, setMode] = useState('connecting') // connecting | live | demo
  const [error, setError] = useState(null)
  const [updatedAt, setUpdatedAt] = useState(null)
  const shipsRef = useRef(new Map()) // mmsi → ship(Map 便于 AIS 实时更新)
  const pendingStaticRef = useRef(new Map()) // mmsi → 先到的静态信息(船名/船型等)
  const simRef = useRef({ time: Date.now(), speed: 60, lastReal: 0 })
  const frameRef = useRef(0)
  const wsRef = useRef(null)
  const controllerRef = useRef(null)
  const reconnectRef = useRef(null)
  const bboxRef = useRef(bbox)
  bboxRef.current = bbox

  // 上报视野给 Worker 的 DO:下行只推视野内的船(World 视野传 null = 不过滤)
  const sendViewport = useCallback((ws) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      const b = bboxRef.current
      ws.send(JSON.stringify({ type: 'viewport', bbox: Array.isArray(b) ? b : null }))
    } catch { /* socket 已关闭 */ }
  }, [])

  // 演示船队兜底
  const initDemo = useCallback(() => {
    const demo = generateShips(400, 42)
    shipsRef.current = new Map(demo.map((s) => [String(s.mmsi), s]))
    setShips(demo)
    setMode('demo')
    setUpdatedAt(null)
  }, [])

  const rememberStatic = useCallback((mmsi, st) => {
    const m = pendingStaticRef.current
    m.set(mmsi, { ...(m.get(mmsi) || {}), ...st })
    // 缓存有上限:位置消息迟迟不来时按插入顺序淘汰
    if (m.size > MAX_PENDING_STATIC) m.delete(m.keys().next().value)
  }, [])

  // AIS 实时流
  useEffect(() => {
    if (!enabled) return
    // 用 controller 实例隔离每次连接:StrictMode 双渲染时旧实例 stop 后不会影响新实例
    const controller = createShipStream({
      shipsRef, pendingStaticRef, wsRef, rememberStatic, sendViewport, initDemo, setMode, setError, setShips,
    })
    controllerRef.current = controller
    controller.start()
    reconnectRef.current = controller.reconnect
    return () => {
      reconnectRef.current = null
      controller.stop()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [enabled, initDemo, rememberStatic, sendViewport])

  // 视野变化:通知 DO 更新过滤范围,并清掉离屏且 2 分钟没更新的船,避免长时间拖动后内存被离屏船占满
  useEffect(() => {
    if (!enabled) return
    const t = setTimeout(() => {
      sendViewport(wsRef.current)
      if (!bbox) return
      const [w, s, e, n] = bbox
      const now = Date.now()
      for (const [mmsi, sh] of shipsRef.current) {
        const lo = sh.coord?.[0], la = sh.coord?.[1]
        if (!Number.isFinite(lo) || !Number.isFinite(la)) continue
        const inside = la >= s && la <= n && (w <= e ? lo >= w && lo <= e : lo >= w || lo <= e)
        if (!inside && now - (sh.lastSeen || 0) > 120000) shipsRef.current.delete(mmsi)
      }
    }, 600)
    return () => clearTimeout(t)
  }, [enabled, bbox?.[0], bbox?.[1], bbox?.[2], bbox?.[3], sendViewport])

  // 低频同步到 React(live: 1.5s;demo: 200ms 推进)
  useEffect(() => {
    if (!enabled) return
    if (mode === 'live') {
      const t = setInterval(() => {
        frameRef.current++
        const now = Date.now()
        let latest = 0
        for (const [mmsi, s] of shipsRef.current) {
          if (now - (s.lastSeen || 0) > STALE_MS) shipsRef.current.delete(mmsi)
          else if (s.lastSeen > latest) latest = s.lastSeen
        }
        if (latest) setUpdatedAt(latest)
        setShips([...shipsRef.current.values()])
      }, 1500)
      return () => clearInterval(t)
    }
    if (mode === 'demo') {
      let last = Date.now()
      const iv = setInterval(() => {
        const now = Date.now()
        const dt = now - last
        last = now
        const sim = simRef.current
        sim.time += dt * sim.speed
        advanceShips([...shipsRef.current.values()], dt, sim.speed)
        frameRef.current++
        setShips([...shipsRef.current.values()].map((s) => ({ ...s })))
      }, 200)
      return () => clearInterval(iv)
    }
  }, [enabled, mode])

  const setSimSpeed = (s) => { simRef.current.speed = s }
  const resetSim = () => { simRef.current.time = Date.now() }
  // 刷新 = 断开重连(上游 Key 失效/长时间无数据时手动恢复)
  // 演示兜底后 socket 已关闭,必须能重新发起连接,否则按钮点了没反应
  const refresh = () => {
    const controller = controllerRef.current
    if (controller) {
      controller.refresh()
      return
    }
    reconnectRef.current?.()
  }

  return {
    ships, mode, error, updatedAt,
    shipsRef, frameRef, simRef,
    setSimSpeed, resetSim, refresh,
    // 只有 demo 才写「演示数据」；连接/重连中如实说是正在连接 AIS 流
    source: mode === 'live' ? COPY.ship.sourceNote.live
      : mode === 'demo' ? COPY.ship.sourceNote.demo
        : COPY.ship.sourceNote.connecting,
  }
}

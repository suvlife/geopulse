// Durable Object:全局单例共享一条 aisstream 上游连接,扇出给所有客户端
// aisstream 免费账号只允许少量并发 WebSocket,必须在服务端做单例复用
// Key 只存在 Worker secret(AIS_API_KEY),浏览器端不接触 Key,也不直连 aisstream
//
// 错误帧契约(A-10):
//   - 只有结构完整的 AIS 消息(有 MessageType 且 Message[MessageType] 为对象)才算有效帧;
//   - 上游 error 帧 / 缺 MessageType 的纯错误帧 / 非 JSON 帧一律不下发、不刷新
//     lastMessageAt,计入 consecutiveErrors 并触发断开/指数退避;
//   - 退避计数只在收到有效 AIS 消息后清零(订阅成功不代表上游可用);
//   - 前端同样必须只在有效消息分支调用 markLive()/重置 watchdog/重连计数。
//
// 诊断脱敏(A-09):lastError 只保存稳定类别 + 时间戳,绝不保存上游原文、Key 或订阅报文。

const RECONNECT_MIN = 2000
const RECONNECT_MAX = 30000
// 上游 WebSocket 握手 open 超时:aisstream 长时间不 open 时不能一直挂在“连接中”
export const AIS_OPEN_TIMEOUT_MS = 10000
// 结构损坏但无法确认是 error 帧的,连续 3 条才断开,避免单条噪音触发抖动
const INVALID_FRAME_LIMIT = 3

export const AIS_ERROR_CATEGORIES = ['auth', 'rate_limit', 'timeout', 'network', 'upstream', 'decode']
const ERROR_CATEGORIES = new Set(AIS_ERROR_CATEGORIES)

// 只承认订阅里明确请求的五种 AIS 消息类型;未知类型/空 Message 不得刷新 live 状态。
export const AIS_MESSAGE_TYPES = [
  'PositionReport',
  'StandardClassBPositionReport',
  'ExtendedClassBPositionReport',
  'ShipStaticData',
  'StaticDataReport',
]
const POSITION_TYPES = new Set(AIS_MESSAGE_TYPES.slice(0, 3))
const KNOWN_TYPE_SET = new Set(AIS_MESSAGE_TYPES)

// 公开状态的 firstType 只允许固定枚举,不承载任何上游字符串
export const AIS_DATA_KINDS = ['string', 'arraybuffer', 'view', 'blob', 'other']
const dataKind = (d) => (typeof d === 'string' ? 'string'
  : d instanceof ArrayBuffer ? 'arraybuffer'
    : ArrayBuffer.isView(d) ? 'view'
      : typeof d?.text === 'function' ? 'blob'
        : 'other')

// 判断点是否在 [west, south, east, north] 内;west > east 表示跨 180° 经线
export function inBox(lon, lat, box) {
  if (!box) return true
  const [w, s, e, n] = box
  if (lat < s || lat > n) return false
  return w <= e ? lon >= w && lon <= e : lon >= w || lon <= e
}

// 只从上游错误文本里提取稳定类别;原文不回传、不落盘、不打印。
export function aisErrorCategory(text) {
  const raw = typeof text === 'string' ? text
    : typeof text?.message === 'string' ? text.message
      : typeof text?.code === 'string' ? text.code
        : ''
  const s = raw.toLowerCase()
  if (/api[_ -]?key|unauthor|invalid.*(key|token)|token.*(invalid|expired)|forbidden|not authorized|403\b/.test(s)) return 'auth'
  if (/rate|limit|too many|concurr|429\b/.test(s)) return 'rate_limit'
  if (/timeout|timed out|etimedout/.test(s)) return 'timeout'
  if (/network|dns|connect|socket|unavailable|closed|503\b/.test(s)) return 'network'
  return 'upstream'
}

// 纯函数:供 DO 与测试使用。返回 kind=valid/error/invalid,不返回任何原始报文。
export function classifyAisFrame(data) {
  if (typeof data !== 'string' || !data.trim()) return { kind: 'invalid', category: 'decode' }
  let j
  try {
    j = JSON.parse(data)
  } catch {
    return { kind: 'invalid', category: 'decode' }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { kind: 'invalid', category: 'decode' }
  if (Object.prototype.hasOwnProperty.call(j, 'error') && j.error != null) {
    return { kind: 'error', category: aisErrorCategory(j.error) }
  }
  const msgObj = j.Message && typeof j.Message === 'object' && !Array.isArray(j.Message) ? j.Message : null
  const type = j.MessageType
  const typeValid = typeof type === 'string' && /^[A-Za-z][A-Za-z0-9]{1,40}$/.test(type)
  const nestedError = (body) => body && typeof body === 'object' && !Array.isArray(body)
    && Object.prototype.hasOwnProperty.call(body, 'error') && body.error != null
  // 嵌套错误体(如 Message.PositionReport.error)与前端 body?.error 拒绝口径一致:
  // 有 MessageType 时只看对应消息体;缺 MessageType 时才扫描已知类型,归类 error 并提取原因。
  if (typeValid) {
    const typed = msgObj ? msgObj[type] : null
    if (nestedError(typed)) return { kind: 'error', category: aisErrorCategory(typed.error) }
  } else if (msgObj) {
    for (const known of AIS_MESSAGE_TYPES) {
      const body = msgObj[known]
      if (nestedError(body)) return { kind: 'error', category: aisErrorCategory(body.error) }
    }
  }
  if (!typeValid) {
    // 上游把纯错误对象发过来(没有 MessageType):按错误帧立即断开,不等 3 条
    return { kind: 'error', category: 'upstream' }
  }
  if (!KNOWN_TYPE_SET.has(type)) return { kind: 'invalid', category: 'upstream' }
  const body = msgObj ? msgObj[type] : null
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !Number.isFinite(body.UserID) || body.UserID <= 0) {
    return { kind: 'invalid', category: 'upstream' }
  }
  let pos = null
  if (POSITION_TYPES.has(type)) {
    // 位置帧必须带可用坐标:越界哨兵(91/181)与 (0,0) 不算有效位置,
    // 不得让它们刷新 lastMessageAt / 重连计数。
    const latOk = Number.isFinite(body.Latitude) && Math.abs(body.Latitude) <= 90
    const lonOk = Number.isFinite(body.Longitude) && Math.abs(body.Longitude) <= 180
    if (!latOk || !lonOk || (body.Latitude === 0 && body.Longitude === 0)) {
      return { kind: 'invalid', category: 'upstream' }
    }
    pos = [body.Longitude, body.Latitude]
  }
  return { kind: 'valid', messageType: type, pos }
}

const clampInt = (v, min, max) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : min)

export class AISHub {
  constructor(state, env) {
    this.state = state
    this.env = env
    this.upstream = null
    this.openTimer = null
    this.clients = new Set()
    this.clientBox = new Map() // 客户端 → 视野 bbox(null = 不过滤)
    this.connecting = false
    this.retry = 0
    this.retryAt = 0
    this.lastError = null
    this.lastMessageAt = 0
    this.consecutiveErrors = 0
    this.validMessages = 0
    this.errorFrames = 0
    this.invalidFrames = 0
    this.decodeErrors = 0
    this.msgEvents = 0
    this.subscribed = false
    // 退避与最近错误跨 DO 重启/回收保留,避免失效 Key 下每次实例重建都从 2s 开始猛打
    if (typeof this.state.blockConcurrencyWhile === 'function') this.state.blockConcurrencyWhile(async () => {
      try {
        const storedRetry = await this.state.storage.get('ais:retry')
        const storedRetryAt = await this.state.storage.get('ais:retryAt')
        const storedLastError = await this.state.storage.get('ais:lastError')
        const storedErrors = await this.state.storage.get('ais:consecutiveErrors')
        this.retry = clampInt(storedRetry, 0, 100)
        this.retryAt = Number.isFinite(storedRetryAt) ? storedRetryAt : 0
        this.consecutiveErrors = clampInt(storedErrors, 0, 100)
        if (storedLastError && typeof storedLastError === 'object'
          && ERROR_CATEGORIES.has(storedLastError.category) && Number.isFinite(storedLastError.at)) {
          this.lastError = { category: storedLastError.category, at: storedLastError.at }
        }
      } catch {
        console.warn('ais_state_load_failed')
      }
    })
  }

  async saveState() {
    try {
      const entries = {
        'ais:retry': this.retry,
        'ais:retryAt': this.retryAt,
        'ais:consecutiveErrors': this.consecutiveErrors,
      }
      if (this.lastError) entries['ais:lastError'] = this.lastError
      await this.state.storage.put(entries)
      if (!this.lastError) await this.state.storage.delete('ais:lastError')
    } catch {
      console.warn('ais_state_persist_failed')
    }
  }

  // WebSocket 事件回调没有 ctx,用 DO 的 waitUntil 保证状态写入不被提前回收。
  saveStateSoon() {
    const task = this.saveState()
    try {
      if (typeof this.state.waitUntil === 'function') this.state.waitUntil(task)
    } catch { /* 状态持久化失败已在 saveState 内记录 */ }
  }

  scheduleReconnect() {
    if (!this.clients.size) return
    const delay = Math.min(RECONNECT_MAX, RECONNECT_MIN * 2 ** Math.min(this.retry, 4))
    this.retry = Math.min(100, this.retry + 1)
    this.retryAt = Date.now() + delay
    // DO 用 alarm 做可靠延时(普通 setTimeout 在休眠/回收后会丢)
    Promise.resolve(this.state.storage.setAlarm(this.retryAt)).catch(() => {})
    this.saveStateSoon()
  }

  async alarm() {
    this.retryAt = 0
    await this.saveState()
    if (this.clients.size) await this.connectUpstream()
  }

  // 失败只记类别与时间;原始报文可能含 Key,绝不保存/广播。
  noteFailure(category, kind) {
    const cat = ERROR_CATEGORIES.has(category) ? category : 'upstream'
    if (kind === 'error') this.errorFrames++
    else this.invalidFrames++
    this.consecutiveErrors++
    this.lastError = { category: cat, at: Date.now() }
    console.warn('ais frame rejected', { kind, category: cat })
    this.saveStateSoon()
  }

  clearOpenTimer() {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer)
      this.openTimer = null
    }
  }

  // 异常安全的 alarm 取消:DO storage 与测试桩都可能缺 deleteAlarm 或同步抛错。
  cancelPendingAlarm() {
    try {
      const storage = this.state?.storage
      if (storage && typeof storage.deleteAlarm === 'function') {
        Promise.resolve(storage.deleteAlarm()).catch(() => {})
      }
    } catch { /* 取消失败不影响客户端摘除与连接关闭 */ }
  }

  // 无客户端/无 Key 时统一收尾:清 timer、摘引用、关上游、取消无意义 alarm,不排程重连。
  closeUpstreamWhenIdle() {
    this.clearOpenTimer()
    this.connecting = false
    this.subscribed = false
    if (this.upstream) {
      const ws = this.upstream
      this.upstream = null
      try { ws.close() } catch {}
    }
    this.cancelPendingAlarm()
  }

  // 下游客户端断开/发送失败/no-key 清理共用:摘除客户端;最后一个访客离开后关闭上游,
  // 避免 DO 空转计费(下次连接重新建立),沿用旧行为不排程重连。
  dropClient(client) {
    this.clients.delete(client)
    this.clientBox.delete(client)
    if (this.clients.size) return
    this.closeUpstreamWhenIdle()
  }

  // 主动摘除旧连接引用并立即排程,不依赖 close 回调最终到达(避免空转/延迟重连)。
  teardownUpstream(ws, code, reason) {
    if (this.upstream !== ws) return
    this.clearOpenTimer()
    this.upstream = null
    this.connecting = false
    this.subscribed = false
    try { ws.close(code, reason) } catch {}
    this.scheduleReconnect()
  }

  // 显式 error 帧立即断开;结构损坏帧连续 3 条断开。
  maybeDisconnect(ws, frame) {
    const limit = frame?.kind === 'error' ? 1 : INVALID_FRAME_LIMIT
    if (this.consecutiveErrors < limit) return
    this.teardownUpstream(ws, 1011, frame?.kind === 'error' ? 'upstream error' : 'invalid frame')
  }

  async connectUpstream() {
    if (!this.env.AIS_API_KEY) {
      // 统一通过 dropClient 收尾:关闭并摘除所有客户端,清理可能残留的上游/定时器/alarm
      const hadClients = this.clients.size > 0
      for (const c of [...this.clients]) {
        try { c.close(1011, 'server misconfigured') } catch {}
        this.dropClient(c)
      }
      this.clients.clear()
      this.clientBox.clear()
      if (!hadClients) this.closeUpstreamWhenIdle()
      return
    }
    if (this.upstream && this.upstream.readyState === 1) return
    if (this.connecting) return
    // 客户端重新加入不能绕过退避:退避窗口内只续 alarm,不再打上游
    if (this.retryAt && Date.now() < this.retryAt) {
      Promise.resolve(this.state.storage.setAlarm(this.retryAt)).catch(() => {})
      return
    }
    this.connecting = true
    this.subscribed = false
    try {
      let ws
      let subscribed = false
      let opened = false
      const subscribe = () => {
        if (this.upstream !== ws) {
          try { ws.close(1011, 'stale connection') } catch {}
          return
        }
        if (subscribed) return
        try {
          const payload = JSON.stringify({
            APIKey: this.env.AIS_API_KEY,
            // 上游仍订阅全球:免费账号只有 1 条连接,多访客视野的并集基本就是全球;
            // 下行按每个客户端的视野在 DO 内过滤,减少浏览器带宽与渲染压力
            BoundingBoxes: [[[-90, -180], [90, 180]]],
            // 不指定时 aisstream 基本只推位置报文,拿不到船型/目的港等静态档案
            FilterMessageTypes: AIS_MESSAGE_TYPES,
          })
          ws.send(payload)
          subscribed = true
          this.subscribed = true
          this.connecting = false
          // 注意:订阅成功不等于上游可用,retry 只在收到有效 AIS 消息后清零
          console.log('ais subscribed, bytes:', payload.length)
        } catch (e) {
          // 发送失败必须断开重连,否则会一直挂在“已连接但没有订阅”的空转状态
          console.warn('ais subscribe failed', aisErrorCategory(e?.message))
          this.noteFailure('network', 'error')
          this.teardownUpstream(ws, 1011, 'subscribe failed')
        }
      }

      // 用标准 WebSocket 连接(本地同 key 验证可用)
      ws = new WebSocket('wss://stream.aisstream.io/v0/stream')
      this.upstream = ws
      this.clearOpenTimer()
      const openTimer = setTimeout(() => {
        // 只清理自己的 timer 句柄,绝不误伤之后新建连接的 timer
        if (this.openTimer === openTimer) this.openTimer = null
        // 超时后若仍是当前连接且尚未 open:记稳定类别 timeout 并沿用退避重连
        if (this.upstream !== ws || opened) return
        console.warn('ais upstream open timeout', { category: 'timeout' })
        this.consecutiveErrors++
        this.lastError = { category: 'timeout', at: Date.now() }
        this.teardownUpstream(ws, 1011, 'open timeout')
        if (!this.clients.size) this.saveStateSoon()
      }, AIS_OPEN_TIMEOUT_MS)
      this.openTimer = openTimer
      ws.addEventListener('open', () => {
        if (this.upstream !== ws) {
          // 旧连接迟到的 open:不得清理新连接的握手 timer
          try { ws.close(1011, 'stale connection') } catch {}
          return
        }
        opened = true
        this.clearOpenTimer()
        subscribe()
      })
      ws.addEventListener('message', async (e) => {
        // 旧连接迟到的消息:绝不能影响新连接的状态或扇出
        if (this.upstream !== ws) return
        this.msgEvents++
        // 只记录固定枚举,不把任意构造函数名/上游字符串带进公开状态
        if (!this.firstType) this.firstType = dataKind(e.data)
        // aisstream 发二进制消息,统一转文本再扇出:
        // Workers 可能给 ArrayBuffer / Uint8Array / Blob,三种都要处理
        let data
        try {
          const d = e.data
          if (typeof d === 'string') data = d
          else if (d instanceof ArrayBuffer) data = new TextDecoder().decode(d)
          else if (ArrayBuffer.isView(d)) data = new TextDecoder().decode(d)
          else if (typeof d?.text === 'function') data = await d.text()
          else data = String(d)
        } catch {
          // Blob.text() 是异步的:等待期间连接可能已被替换,旧连接的异常不得污染新连接
          if (this.upstream !== ws) return
          this.decodeErrors++
          this.noteFailure('decode', 'invalid')
          this.maybeDisconnect(ws, { kind: 'invalid' })
          return
        }
        if (this.upstream !== ws) return

        const frame = classifyAisFrame(data)
        if (frame.kind !== 'valid') {
          this.noteFailure(frame.category, frame.kind)
          this.maybeDisconnect(ws, frame)
          return
        }

        // 有效 AIS 消息:恢复状态、刷新 lastMessageAt,并原样扇出
        const wasFailing = this.retry !== 0 || this.retryAt !== 0 || this.lastError
        this.validMessages++
        this.consecutiveErrors = 0
        this.lastError = null
        this.lastMessageAt = Date.now()
        if (wasFailing) {
          this.retry = 0
          this.retryAt = 0
          this.saveStateSoon()
          this.cancelPendingAlarm()
        }
        if (!this._loggedFirst) {
          this._loggedFirst = true
          console.log('ais first valid message bytes:', data.length)
        }
        const pos = frame.pos
        for (const c of this.clients) {
          if (pos && !inBox(pos[0], pos[1], this.clientBox.get(c))) continue
          try { c.send(data) } catch {
            this.dropClient(c)
          }
        }
      })
      ws.addEventListener('close', (ev) => {
        if (this.upstream !== ws) return
        this.clearOpenTimer()
        // 只记录状态码,不记录 reason(可能被上游回显敏感内容)
        console.log('ais upstream close code:', ev?.code ?? 'unknown')
        this.upstream = null
        this.connecting = false
        this.subscribed = false
        this.scheduleReconnect()
      })
      ws.addEventListener('error', () => {
        if (this.upstream !== ws) return
        this.clearOpenTimer()
        console.warn('ais upstream error')
        // 先摘掉引用再 close:随后的 close 事件会因 upstream !== ws 直接返回,不会二次排程
        this.teardownUpstream(ws, 1011, 'upstream error')
      })
    } catch (e) {
      this.clearOpenTimer()
      this.connecting = false
      this.upstream = null
      this.subscribed = false
      console.warn('ais connect failed', aisErrorCategory(e?.message))
      this.noteFailure('network', 'error')
      this.scheduleReconnect()
    }
  }

  async fetch(request) {
    const url = new URL(request.url)
    // 运维诊断:显式白名单字段,不暴露 Key、原始 payload 或订阅消息
    if (url.pathname === '/status') {
      return Response.json({
        clients: this.clients.size,
        connecting: this.connecting,
        retry: this.retry,
        retryAt: this.retryAt || null,
        reconnectInMs: this.retryAt ? Math.max(0, this.retryAt - Date.now()) : 0,
        upstream: this.upstream ? this.upstream.readyState : null,
        subscribed: this.subscribed,
        msgEvents: this.msgEvents,
        validMessages: this.validMessages,
        errorFrames: this.errorFrames,
        invalidFrames: this.invalidFrames,
        decodeErrors: this.decodeErrors,
        consecutiveErrors: this.consecutiveErrors,
        firstType: typeof this.firstType === 'string' ? this.firstType.slice(0, 40) : null,
        lastError: this.lastError ? { category: this.lastError.category, at: this.lastError.at } : null,
        lastMessageAt: this.lastMessageAt || null,
        keyConfigured: Boolean(this.env?.AIS_API_KEY),
        now: Date.now(),
      }, { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expect websocket', { status: 426 })
    }
    if (this.clients.size >= 500) {
      return new Response('too many clients', { status: 503 })
    }
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.accept()
    this.clients.add(server)
    this.clientBox.set(server, null)

    const drop = () => this.dropClient(server)
    server.addEventListener('close', drop)
    server.addEventListener('error', drop)

    // 客户端上报视野(地图 moveend 后发送);只用于扇出过滤,不影响上游订阅
    server.addEventListener('message', (e) => {
      try {
        const msg = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data))
        if (msg?.type !== 'viewport') return
        const b = msg.bbox
        if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)) {
          this.clientBox.set(server, null) // 无效/空视野 → 不过滤
          return
        }
        const [w, s, e, n] = b.map(Number)
        if (Math.abs(s) > 90 || Math.abs(n) > 90 || Math.abs(w) > 360 || Math.abs(e) > 360 || s > n) {
          this.clientBox.set(server, null)
          return
        }
        this.clientBox.set(server, [w, s, e, n])
      } catch { /* 非本协议的客户端消息忽略 */ }
    })

    this.state.waitUntil(this.connectUpstream())

    return new Response(null, { status: 101, webSocket: client })
  }
}

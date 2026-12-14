// Durable Object:航迹 KV 写入的单例协调者(A-31)。
//
// 之前的实现直接在 Worker 请求里做 KV get→merge→put:并发请求会丢更新,
// 且只有"每格 600s"的局部节流,大约 7 个活跃网格就能把 KV 免费额度(1000 写/天)耗尽。
// 现在:
//   - 所有写入经单例 DO(global-trails)串行排队,单实例保证同一时刻只有一条
//     get→merge→put 在跑;
//   - DO 持久化全局每日写入预算(默认 800 写/天,按 UTC 日重置),
//     写 KV 前先预扣额度,失败不返还,避免异常/重启导致超发;
//   - 每格最近成功写入时间也持久化在 DO storage,即使 KV 读到了旧值也不会绕过 600s 节流;
//   - KV 键名/数据格式/600s 节流/150 架/60 点/6h TTL 全部保持,旧航迹数据继续可读;
//   - 写入失败只记录稳定类别/计数,不记录机号等明细,不静默吞错。
//
// 主响应通过 ctx.waitUntil 等待本 DO,DO 的时延不会阻塞 /flights 响应体。

export const TRAIL_DAILY_WRITE_LIMIT = 800
export const TRAIL_CELL_THROTTLE_MS = 600000
export const TRAIL_MAX_PLANES_PER_CELL = 150
export const TRAIL_MAX_POINTS_PER_PLANE = 60
export const TRAIL_RETENTION_MS = 6 * 3600e3
export const TRAIL_KV_TTL_SECONDS = 6 * 3600
// 单例名固定:所有 Worker 请求都落到同一个 DO 实例,预算才是"全局"的
export const TRAIL_HUB_OBJECT_NAME = 'global-trails'

const BUDGET_KEY = 'budget'
const cellMetaKey = (cell) => `cell:${cell}`

// 与 /trail 的 icao24 契约一致(6 位十六进制,允许 ~ 前缀),同时阻断
// __proto__/constructor 之类的特殊键进入航迹对象。
const validHex = (hex) => typeof hex === 'string' && /^~?[0-9a-f]{6}$/i.test(hex)
const validCoord = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon)
  && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
const roundCoord = (v) => +(+v).toFixed(3)
const altKind = (raw) => (raw === 'ground' ? 'ground' : Number.isFinite(raw) ? raw : null)
const latestPointTs = (arr) => {
  if (!Array.isArray(arr)) return 0
  for (let i = arr.length - 1; i >= 0; i--) {
    if (Number.isFinite(arr[i]?.[0])) return arr[i][0]
  }
  return 0
}

// Worker 侧先把上游机队裁剪成紧凑元组,限制 DO 请求体大小:
// [hex, lon, lat, alt_baro] ; 只保留最近(按 dst)150 架,和旧实现一致。
export function prepareTrailPlanes(planes, limit = TRAIL_MAX_PLANES_PER_CELL) {
  if (!Array.isArray(planes)) return []
  return planes
    .filter((a) => a && validHex(a.hex) && validCoord(a.lat, a.lon))
    .sort((a, b) => {
      const da = Number.isFinite(a.dst) ? a.dst : 1e9
      const db = Number.isFinite(b.dst) ? b.dst : 1e9
      return da - db
    })
    .slice(0, limit)
    .map((a) => [a.hex, a.lon, a.lat, altKind(a.alt_baro)])
}

// DO 侧再做一次校验:Worker 到 DO 之间也不信任任意输入。
export function sanitizeTrailPlanes(planes, limit = TRAIL_MAX_PLANES_PER_CELL) {
  if (!Array.isArray(planes)) return []
  const out = []
  for (const p of planes) {
    if (!Array.isArray(p) || p.length < 4) continue
    const [hex, lon, lat, altRaw] = p
    if (!validHex(hex) || !validCoord(lat, lon)) continue
    out.push([hex, +lon, +lat, altKind(altRaw)])
    if (out.length >= limit) break
  }
  return out
}

// 只接受 Worker 规范化过的网格键(如 "31.5,121"),防止任意 KV 键注入。
export function normalizeTrailCell(cell) {
  if (typeof cell !== 'string' || cell.length > 40) return null
  const parts = cell.split(',')
  if (parts.length !== 2) return null
  const lat = Number(parts[0])
  const lon = Number(parts[1])
  if (!validCoord(lat, lon)) return null
  return `${parts[0]},${parts[1]}`
}

// 纯函数:旧 KV 结构 { updated, planes: { hex: [[ts, lon, lat, altM], ...] } }。
// 对损坏/旧格式字段保持宽容,避免一条坏航迹把整个网格写入打挂。
export function mergeTrailData(existing, planes, now) {
  const ts = Math.round(now / 1000)
  const cutoff = now - TRAIL_RETENTION_MS
  const src = existing && typeof existing === 'object'
    && existing.planes && typeof existing.planes === 'object' ? existing.planes : {}
  // 无原型对象:即使旧 KV 里混入 __proto__ 键,merge 也不会改原型或污染新对象
  const out = Object.create(null)
  for (const [hex, arr] of Object.entries(src)) {
    if (!validHex(hex) || !Array.isArray(arr)) continue
    const kept = arr.filter((pt) => Array.isArray(pt) && Number.isFinite(pt[0]) && pt[0] * 1000 > cutoff)
    if (kept.length) out[hex] = kept.slice(-TRAIL_MAX_POINTS_PER_PLANE)
  }
  for (const [hex, lon, lat, altRaw] of planes) {
    const altM = altRaw === 'ground' ? 0 : Number.isFinite(altRaw) ? Math.round(altRaw * 0.3048) : null
    const arr = out[hex] || []
    arr.push([ts, roundCoord(lon), roundCoord(lat), altM])
    out[hex] = arr.slice(-TRAIL_MAX_POINTS_PER_PLANE)
  }
  // 总量硬上限:旧 KV 可能已有 150 架,合并本批后不能膨胀到 150+。
  // 保留最近有更新的机号;同一时间戳(本批全部是 now)按本批的 dst 顺序。
  const entries = Object.entries(out)
  if (entries.length > TRAIL_MAX_PLANES_PER_CELL) {
    const batchOrder = new Map(planes.map(([hex], index) => [hex, index]))
    const kept = entries.sort(([ha, aa], [hb, ab]) => (
      latestPointTs(ab) - latestPointTs(aa)
      || (batchOrder.get(ha) ?? 1e6) - (batchOrder.get(hb) ?? 1e6)
      || (ha < hb ? -1 : ha > hb ? 1 : 0)
    )).slice(0, TRAIL_MAX_PLANES_PER_CELL)
    const pruned = Object.create(null)
    for (const [hex, arr] of kept) pruned[hex] = arr
    return { updated: now, planes: pruned }
  }
  return { updated: now, planes: out }
}

// 剩余一致性说明:KV 读仍可能有最多 ~60s 的最终一致窗口。本 DO 用串行队列
// + 持久化的每格最近写入时间(600s 节流)避免并发丢失与节流绕过;若未来要求
// "一个点都不能丢",需要把权威航迹也持久化到 DO storage,而不是只依赖 KV。

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10)

const intOr = (v, fallback = 0) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fallback)

export class TrailHub {
  constructor(state, env) {
    this.state = state
    this.env = env
    // 显式 Promise 队列:DO 虽然是单线程,但 await KV 时仍可能让出执行权,
    // 光靠"单例"并不等于跨 await 的串行;队列保证同一实例内严格顺序。
    this.queue = Promise.resolve()
    this.budget = null
    this.stats = {
      records: 0,
      writes: 0,
      skippedBudget: 0,
      skippedThrottle: 0,
      kvReadErrors: 0,
      kvWriteErrors: 0,
      persistErrors: 0,
    }
    this.lastBudgetLogDay = null
    // 读不到持久化预算时禁止写 KV(fail-closed):宁可暂停航迹记录,也不能从 0 重算突破 800/天
    this.budgetLoadFailed = false
    this.budgetUnavailableLogged = false
    if (typeof this.state.blockConcurrencyWhile === 'function') this.state.blockConcurrencyWhile(async () => {
      try {
        const saved = await this.state.storage.get(BUDGET_KEY)
        if (saved && typeof saved === 'object') {
          this.budget = { day: String(saved.day || ''), writes: intOr(saved.writes) }
        }
      } catch {
        this.budgetLoadFailed = true
        this.stats.persistErrors++
        console.warn('trail_budget_load_failed')
      }
    })
  }

  // 单例 DO 的写入口:同一实例内串行,失败后队列继续推进。
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/status') {
      return Response.json({
        limit: TRAIL_DAILY_WRITE_LIMIT,
        budget: this.budget,
        stats: this.stats,
      })
    }
    if (url.pathname !== '/record' || request.method !== 'POST') {
      return Response.json({ error: 'not found' }, { status: 404 })
    }
    const task = this.queue.then(() => this.handleRecord(request))
    // 记录失败不能把队列卡死;下一条请求仍必须执行
    this.queue = task.catch(() => {})
    return task
  }

  // 预算先扣再写:KV 写失败不返还,保证"最多 800 次"是硬上限。
  reserveBudget(nowMs) {
    const day = utcDay(nowMs)
    const current = this.budget && typeof this.budget === 'object' ? this.budget : { day, writes: 0 }
    if (current.day !== day) {
      this.budget = { day, writes: 0 }
    } else {
      this.budget = { day, writes: intOr(current.writes) }
    }
    if (this.budget.writes >= TRAIL_DAILY_WRITE_LIMIT) {
      this.stats.skippedBudget++
      if (this.lastBudgetLogDay !== day) {
        this.lastBudgetLogDay = day
        console.warn('trail_daily_budget_exhausted', { day, limit: TRAIL_DAILY_WRITE_LIMIT })
      }
      return null
    }
    this.budget.writes += 1
    return this.budget
  }

  async persistBudget() {
    try {
      await this.state.storage.put(BUDGET_KEY, this.budget)
      return true
    } catch {
      this.stats.persistErrors++
      console.warn('trail_budget_persist_failed')
      return false
    }
  }

  async handleRecord(request) {
    this.stats.records++
    let payload
    try {
      payload = await request.json()
    } catch {
      return Response.json({ ok: false, error: 'bad json' }, { status: 400 })
    }
    const cell = normalizeTrailCell(payload?.cell)
    if (!cell) return Response.json({ ok: false, error: 'bad cell' }, { status: 400 })
    const nowMs = Number.isFinite(payload?.now) ? payload.now : Date.now()
    const planes = sanitizeTrailPlanes(payload?.planes)
    if (!planes.length) return Response.json({ ok: true, wrote: 0, skipped: 'empty', cell })

    if (this.budgetLoadFailed) {
      if (!this.budgetUnavailableLogged) {
        this.budgetUnavailableLogged = true
        console.warn('trail_budget_unavailable')
      }
      return Response.json({ ok: false, wrote: 0, skipped: 'budget_unavailable', cell })
    }

    const day = utcDay(Date.now())
    if (this.budget?.day === day && intOr(this.budget.writes) >= TRAIL_DAILY_WRITE_LIMIT) {
      // 预算已尽:连 KV 读都不做,减少无效开销
      this.reserveBudget(Date.now())
      return Response.json({
        ok: true,
        wrote: 0,
        skipped: 'budget',
        cell,
        budget: { day, writes: this.budget.writes, limit: TRAIL_DAILY_WRITE_LIMIT },
      })
    }

    if (!this.env?.TRAILS || typeof this.env.TRAILS.get !== 'function'
      || typeof this.env.TRAILS.put !== 'function') {
      this.stats.kvReadErrors++
      console.warn('trail_kv_unbound', { cell })
      return Response.json({ ok: false, wrote: 0, skipped: 'kv_unbound', cell })
    }

    const key = `trail:${cell}`
    let existing
    try {
      existing = await this.env.TRAILS.get(key, 'json')
    } catch {
      this.stats.kvReadErrors++
      console.warn('trail_kv_read_failed', { cell })
      return Response.json({ ok: false, wrote: 0, skipped: 'kv_read_failed', cell })
    }

    let lastUpdated = Number.isFinite(existing?.updated) ? existing.updated : 0
    try {
      const meta = await this.state.storage.get(cellMetaKey(cell))
      if (meta && Number.isFinite(meta.updated)) lastUpdated = Math.max(lastUpdated, meta.updated)
    } catch {
      this.stats.persistErrors++
      console.warn('trail_cell_meta_load_failed', { cell })
    }
    if (nowMs - lastUpdated < TRAIL_CELL_THROTTLE_MS) {
      this.stats.skippedThrottle++
      return Response.json({ ok: true, wrote: 0, skipped: 'throttle', cell })
    }

    // 先预扣额度并持久化;即使后面的 KV put 失败也不返还。
    // 预算持久化失败时 fail-closed:不写 KV,避免重启后计数丢失突破上限。
    if (!this.reserveBudget(Date.now())) {
      return Response.json({
        ok: true,
        wrote: 0,
        skipped: 'budget',
        cell,
        budget: { ...this.budget, limit: TRAIL_DAILY_WRITE_LIMIT },
      })
    }
    if (!await this.persistBudget()) {
      return Response.json({
        ok: false,
        wrote: 0,
        skipped: 'budget_persist_failed',
        cell,
        budget: { ...this.budget, limit: TRAIL_DAILY_WRITE_LIMIT },
      })
    }

    const next = mergeTrailData(existing, planes, nowMs)
    try {
      await this.env.TRAILS.put(key, JSON.stringify(next), { expirationTtl: TRAIL_KV_TTL_SECONDS })
    } catch (e) {
      this.stats.kvWriteErrors++
      // 只记录错误类别/网格,不记录机号等明细;绝不打印上游 payload。
      console.warn('trail_kv_write_failed', {
        cell,
        code: typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'unknown',
      })
      return Response.json({
        ok: false,
        wrote: 0,
        skipped: 'kv_write_failed',
        cell,
        budget: { ...this.budget, limit: TRAIL_DAILY_WRITE_LIMIT },
      })
    }

    this.stats.writes++
    try {
      await this.state.storage.put(cellMetaKey(cell), { updated: nowMs })
    } catch {
      this.stats.persistErrors++
      console.warn('trail_cell_meta_persist_failed', { cell })
    }
    return Response.json({
      ok: true,
      wrote: planes.length,
      cell,
      budget: { ...this.budget, limit: TRAIL_DAILY_WRITE_LIMIT },
    })
  }
}

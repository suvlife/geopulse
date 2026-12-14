// 五模块(台风 / 地震 / 航班 / 卫星 / 船舶)的状态文案与术语,全站唯一来源。
// 模块清单(标签 / 图标 / 顺序)由 src/content/modules.js 负责,这里只管文案。
//
// 约定(由 tests/content-copy.test.js 强制):
//   1. 加载 / 空 / 错误 / 降级四类状态文案只写在本文件,组件与 hooks 引用,不内联;
//   2. 面板标题固定为「台风追踪 / 地震监测 / 航班追踪 / 卫星追踪 / 船舶追踪」,
//      数据状态只用 BADGE_STATES 里的词,兜底数据统一叫「演示数据」;
//   3. 中文句子用全角标点(：，。（）),省略号统一为单个「…」,
//      中文与英文、数字之间留一个空格;
//   4. 错误与降级文案统一句式:{问题}：{原因}，{下一步}。

// 数据状态徽标词汇表(闭集)
export const BADGE_STATES = ['实时', '加载中…', '连接中…', '加载失败', '演示数据', '已停编', '非实时', '已过期', '暂无数据']

// 徽标 = 来源 · 状态;来源未知时只显示状态
export const badge = (source, state) => (source ? `${source} · ${state}` : state)

const RETRY = '将自动重试'
const MANUAL_RETRY = '可点击右上角 ⟳ 重试'

// 错误句式:{对象}加载失败：{原因}，{下一步}。
// 已有数据时刷新失败:{对象}刷新失败：{原因}，继续显示上一份数据，{下一步}。
const fail = (subject, next) => ({
  load: (reason) => `${subject}加载失败：${reason}，${next}。`,
  stale: (reason) => `${subject}刷新失败：${reason}，继续显示上一份数据，${next}。`,
})

export const COPY = {
  common: {
    loading: '加载中…',
    placeholder: '…',
    justNow: '刚刚',
    updatedAt: '更新于',
    refresh: '立即刷新',
    basemapLoading: '底图加载中…',
    // 卫星地球是按需懒加载的独立 chunk,加载/失败文案同样集中在 copy.js
    globeLoading: '卫星地球加载中…',
    globeLoadFailed: '卫星地球加载失败',
    globeRetry: '重新加载卫星地球',
    // 使用指南面板同样是按需懒加载的独立 chunk
    helpLoading: '使用指南加载中…',
    // 地震热力图的懒加载状态说明(A-40):失败时图例必须回退到散点口径
    heatmap: {
      fallbackNote: '热力图模块加载失败，已回退为散点：颜色与圆圈大小 = 震级 · 扩散圈 = 24h 内 M4.5+',
      fallbackNoteDepth: '热力图模块加载失败，已回退为散点：颜色 = 震源深度，圆圈大小 = 震级，白色外圈 = 深度 ≥70 km',
      loadingNote: '热力图层加载中，当前地图以散点占位',
    },
    // 全局错误边界(A-35):生产只显示通用中文说明,不暴露调用栈/内部路径
    errorBoundary: {
      title: '页面遇到错误',
      detail: '应用遇到意外问题。请刷新页面重试；已加载的设置不会丢失。',
      reload: '刷新页面',
      devTitle: '开发模式错误详情',
    },
  },

  typhoon: {
    title: '台风追踪',
    source: '',
    badge: { loading: '加载中…', live: '实时', failed: '加载失败', history: '已停编', demo: '演示数据', empty: '暂无数据', nonlive: '非实时' },
    loading: '正在加载台风数据…',
    empty: { list: '暂无台风数据', impacts: '预报路径暂不影响重点城市' },
    error: fail('台风数据', RETRY),
    degraded: {
      demo: (reason) => `实时数据源不可用：${reason}，当前显示演示数据，${RETRY}。`,
    },
    footnote: '数据源：中央气象台 / 浙江水利 / USGS · 信息仅供参考，请以官方预警为准',
    // Worker X-Source / X-Cache 的可读来源说明（主源 / 上一年度回退 / 缓存副本）
    originNote: {
      direct: 'istrongcloud · 直连主源',
      primary: 'istrongcloud · Worker 主源',
      fallback: 'istrongcloud · 回退上一年度',
      unknown: 'istrongcloud · 来源未知',
      cacheHit: '边缘缓存',
      stale: (age) => `陈旧副本${age ? `（${age}前）` : ''}`,
    },
  },

  quake: {
    title: '地震监测',
    source: 'USGS',
    badge: { loading: '加载中…', live: '实时', failed: '加载失败', empty: '暂无数据', nonlive: '非实时' },
    loading: '正在加载地震数据…',
    empty: { list: '暂无地震数据', noMatch: '没有符合筛选条件的地震' },
    error: fail('地震数据', RETRY),
    degraded: null,
    feedNote: (minMag) => `30 天档仅包含 M${minMag}+ 地震（免费数据源限制）`,
    footnote: null,
  },

  flight: {
    title: '航班追踪',
    source: 'ADS-B',
    badge: { loading: '加载中…', live: '实时', failed: '加载失败', empty: '暂无数据', nonlive: '非实时' },
    loading: '正在加载航班数据…',
    empty: { list: '当前区域暂无航班数据', noMatch: '没有匹配的航班' },
    error: fail('航班数据', RETRY),
    degraded: null,
    emergency: {
      label: '紧急状态',
      byCode: {
        unlawful: '非法干扰（7500）',
        radio: '无线电故障（7600）',
        general: '一般紧急情况（7700）',
        downed: '飞机失事',
        nordo: '无无线电联络',
      },
    },
    footnote: '数据源：adsb.lol / adsb.fi 社区 ADS-B 网络（免费）· 覆盖：视野中心 463km 半径（虚线圈），移动地图自动加载 · 60s 刷新（Worker 边缘缓存 180s，保护免费配额）· 选中飞机自动拉取服务端历史轨迹（KV 持续记录）+ 本地实时累积',
    sourceNote: {
      cacheHit: '边缘缓存',
      stale: (age) => `陈旧副本${age ? `（${age}前）` : ''}`,
    },
  },

  satellite: {
    title: '卫星追踪',
    source: 'CelesTrak',
    badge: { loading: '加载中…', live: '实时', failed: '加载失败', stale: '非实时', expired: '已过期', empty: '暂无数据', nonlive: '非实时' },
    loading: '正在加载卫星数据…',
    empty: { list: '暂无卫星数据', noMatch: '没有匹配的卫星' },
    error: fail('卫星星历（TLE）', MANUAL_RETRY),
    degraded: {
      stale: (age, expired) => `卫星星历（TLE）已有 ${age}未更新${expired ? '，低轨卫星位置误差可能很大' : ''}。可点击右上角 ⟳ 重新获取。`,
    },
    // 顶栏时间对卫星显示的是 TLE 纪元(星历时间),不是拉取时间
    timeLabel: '星历时间',
    // SATCAT 档案加载失败:详情区必须给出原因与可读等待,不能静默
    satcat: {
      failed: (reason, wait) => `卫星档案加载失败：${reason}${wait ? `；上游要求等待约 ${wait}后再试` : ''}。`,
    },
    footnote: '数据源：CelesTrak NORAD GP（TLE，每 2h 刷新 / 构建快照；上游不可用时回退站点快照，顶部显示星历时间）+ SATCAT 档案 · SGP4 本地推算，卫星逐帧连续运动 · 时间可加速至 1000× · 3D 地球可拖拽 / 缩放 / 旋转，点任意卫星查看照片与档案',
  },

  ship: {
    title: '船舶追踪',
    source: 'aisstream',
    badge: { connecting: '连接中…', live: '实时', failed: '加载失败', demo: '演示数据', empty: '暂无数据', nonlive: '非实时' },
    loading: '正在连接 AIS 实时流…',
    empty: { list: '暂无船舶数据', noMatch: '没有匹配的船舶' },
    error: {
      reconnecting: ({ seconds, attempt, noData }) => (noData
        ? `AIS 实时流连接中断：30 秒内未收到数据，将在 ${seconds} 秒后重连（第 ${attempt} 次）。`
        : `AIS 实时流连接中断，将在 ${seconds} 秒后重连（第 ${attempt} 次）。`),
    },
    degraded: {
      demo: (reason) => `AIS 实时流不可用：${reason}，当前显示演示数据。可点击右上角 ⟳ 重新连接。`,
      reasons: { retries: '连续多次重连失败', unsupported: '浏览器不支持 WebSocket' },
    },
    sourceNote: {
      live: 'aisstream.io 实时（经 Worker）',
      demo: '演示数据（基于真实航道模拟）',
      connecting: '正在连接 AIS 实时流（经 Worker）',
    },
    // 来源只在面板徽标呈现(aisstream · 状态);footer 不再重复来源、不提 aisstream 与「实时流」。
    // 连接中不出现「演示数据」措辞，避免被误读为当前已在演示模式。
    footnote: (mode) => (mode === 'connecting'
      ? '船舶数据经 Worker 单例代理转发（Key 存服务端） · 国籍按 MMSI MID 识别 · 点击船舶查看完整档案'
      : '船舶数据经 Worker 单例代理转发（Key 存服务端），连续重连失败时自动回退到演示数据 · 国籍按 MMSI MID 识别 · 点击船舶查看完整档案'),
  },
}

// ── 错误原因:把上游的英文 / 技术报错统一成中文原因 ──────────────────────────
const HTTP_REASON = {
  400: '请求参数有误',
  401: '需要授权',
  403: '访问被拒绝',
  404: '数据不存在',
  429: '请求过于频繁',
}
const CODE_REASON = {
  'empty-list': '暂无台风记录',
  'no-detail': '台风详情暂缺',
  'tle-unavailable': '本地快照与实时代理均不可用',
  'all sources failed': '所有数据源均不可用',
  'bad coords': '查询参数无效',
}

export function errorReason(e) {
  const name = e?.name || ''
  const msg = String(e?.message ?? e ?? '').trim()
  if (name === 'TimeoutError' || /timed?\s*out|timeout/i.test(msg)) return '请求超时'
  if (name === 'AbortError') return '请求已取消'
  if (/failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(msg)) return '网络连接失败'
  // 只认独立的 3 位状态码:500 ✓,1234 ✗,1.502 ✗
  const codes = [...new Set((msg.match(/(?<![\d.])(\d{3})(?![\d.])/g) || []).map(Number))]
    .filter((c) => c >= 400 && c <= 599)
  if (codes.length) {
    const hint = codes.length > 1
      ? '多个上游服务暂时不可用'
      : HTTP_REASON[codes[0]] || (codes[0] >= 500 ? '服务暂时不可用' : '请求失败')
    return `${hint}（HTTP ${codes.join(' / ')}）`
  }
  return CODE_REASON[msg] || '服务返回了异常数据'
}

// 航班紧急状态代码 → 中文(emergencyOf 的全部可能取值都有对应文案)
export function emergencyLabel(code) {
  return COPY.flight.emergency.byCode[code] || '未知紧急状态'
}

// 相对时间:刚刚 / N 秒前 / N 分钟前 / N 小时前 / N 天前
// 非有限时间戳返回“—”,绝不输出“NaN 天前”(A-32)。
export function timeAgo(t, now) {
  if (!Number.isFinite(t) || !Number.isFinite(now)) return '—'
  const s = Math.max(0, Math.floor((now - t) / 1000))
  if (s < 5) return COPY.common.justNow
  if (s < 60) return `${s} 秒前`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

// 外部数据源:指南里的 source 链接只能指向这里登记过的来源。
// url 必须是 README「数据源」表里记载的真实站点,tests/content-links.test.js 会逐个核对,
// 防止指南里出现编造的链接。modules 是用到该来源的模块 id。
//
// 每条来源还记录它真实的调用方式,tests/content-sources.test.js 会对照 src/hooks、worker、
// scripts 和 CI 配置的源码逐项核对:源码里的地址或间隔变了而这里没改,测试就会失败。
//   access     接入方式:浏览器直连、Worker 代理,还是构建时抓取
//   realtime   实时性类型,取值见 REALTIME_TYPES
//   endpoints  实际调用的地址。{...} 是地址里的变量;via 表示这一跳由谁发起:
//              direct 浏览器直连上游 / worker 浏览器请求本站 Worker /
//              upstream Worker 请求上游 / build 构建时抓取 / snapshot 同源静态快照
//   refresh    刷新间隔与缓存的一句话说明
//   timings    间隔与缓存常量。value 是给人看的数值,code 是它在源码里的字面量
//   fallback   数据源不可用时的降级行为
import { freezeDeep } from './freeze.js'

// 实时性类型:数据以什么节奏更新,只有这四种取值
export const REALTIME_TYPES = freezeDeep({
  stream: { label: '实时流', detail: '上游持续推送，断线后自动重连' },
  poll: { label: '定时轮询', detail: '按固定间隔重新拉取' },
  snapshot: { label: '快照', detail: '整份数据定期更新，不是连续观测' },
  ondemand: { label: '按需查询', detail: '选中对象时查询一次，结果长时间缓存' },
})

const SOURCE_LIST = [
  {
    id: 'istrongcloud',
    name: 'istrongcloud 台风路径数据',
    url: 'https://data.istrongcloud.com/',
    modules: ['typhoon'],
    access: '浏览器直连优先，Worker 代理兜底',
    realtime: 'poll',
    refresh: '前端每 5 分钟轮询；Worker 边缘缓存 5 分钟',
    fallback: '刷新失败时保留上一份真实数据；只有首次加载失败才降级为演示台风',
    endpoints: [
      { via: 'direct', url: 'https://data.istrongcloud.com/v2/data/complex/{year}.json', file: 'src/hooks/useTyphoons.js' },
      { via: 'direct', url: 'https://data.istrongcloud.com/v2/data/complex/{id}.json', file: 'src/hooks/useTyphoons.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/typhoon/list?year={year}', file: 'src/hooks/useTyphoons.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/typhoon/detail?id={id}', file: 'src/hooks/useTyphoons.js' },
      { via: 'upstream', url: 'https://data.istrongcloud.com/v2/data/complex/{year}.json', file: 'worker/worker.js' },
      { via: 'upstream', url: 'https://data.istrongcloud.com/v2/data/complex/{id}.json', file: 'worker/worker.js' },
    ],
    timings: [
      { label: '前端轮询', value: 300000, unit: 'ms', file: 'src/hooks/useTyphoons.js', code: 'setInterval(() => { if (!document.hidden) load() }, 300000)' },
      { label: '列表请求超时', value: 20000, unit: 'ms', file: 'src/hooks/timeouts.js', code: 'typhoonList: 20000' },
      { label: '详情请求超时', value: 12000, unit: 'ms', file: 'src/hooks/timeouts.js', code: 'typhoonDetail: 12000' },
      { label: 'Worker 列表缓存', value: 300, unit: 's', file: 'worker/worker.js', code: '300, ctx, { fallbackUrl' },
      { label: 'Worker 详情缓存', value: 300, unit: 's', file: 'worker/worker.js', code: '300, ctx, { minBytes: 100, plan: UPSTREAM[\'/typhoon/detail\']' },
    ],
  },
  {
    id: 'usgs',
    name: 'USGS 地震数据',
    url: 'https://earthquake.usgs.gov/earthquakes/feed/',
    modules: ['quake'],
    access: '浏览器直连',
    realtime: 'poll',
    refresh: '每 2 分钟轮询（30 天档只含 M4.5+）；页面在后台时暂停，回到前台立即补拉',
    fallback: '没有演示数据；刷新失败时保留上一份并提示错误',
    endpoints: [
      { via: 'direct', url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson', file: 'src/hooks/useEarthquakes.js' },
      { via: 'direct', url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_week.geojson', file: 'src/hooks/useEarthquakes.js' },
      { via: 'direct', url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_month.geojson', file: 'src/hooks/useEarthquakes.js' },
    ],
    timings: [
      { label: '前端轮询', value: 120000, unit: 'ms', file: 'src/hooks/useEarthquakes.js', code: 'const POLL_MS = 120000' },
      { label: '请求超时', value: 20000, unit: 'ms', file: 'src/hooks/useEarthquakes.js', code: 'AbortSignal.timeout(20000)' },
    ],
  },
  {
    id: 'adsb-lol',
    name: 'adsb.lol 社区航班数据',
    url: 'https://api.adsb.lol',
    modules: ['flight'],
    access: 'Worker 代理',
    realtime: 'poll',
    refresh: '前端每 60 秒轮询；Worker 边缘缓存 180 秒（空结果 30 秒）；服务端航迹在回源时顺带写入 KV，同一网格 10 分钟最多写一次，保留 6 小时',
    fallback: '主源超时/网络/5xx 后第二窗口并行重试主源 + adsb.fi，首个非空有效数组胜出；4xx/429 不重试主源但尝试备源；主源空数组尝试备源；两源都无有效数据时，均失败返回 502，有源成功但为空返回 200 空数组（来源标 none，前端空态不显示来源名），前端保留上一份',
    endpoints: [
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/flights?lat={lat}&lon={lon}&dist=250', file: 'src/hooks/useFlights.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/trail?icao24={icao24}&lat={lat}&lon={lon}', file: 'src/hooks/useFlights.js' },
      { via: 'upstream', url: 'https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}', file: 'worker/worker.js' },
    ],
    timings: [
      { label: '前端轮询', value: 60000, unit: 'ms', file: 'src/hooks/useFlights.js', code: 'const POLL_MS = 60000' },
      { label: '请求超时', value: 20000, unit: 'ms', file: 'src/hooks/timeouts.js', code: 'flights: 20000' },
      { label: '位置最大年龄', value: 180, unit: 's', file: 'src/hooks/useFlights.js', code: 'f.posAgeS <= 180' },
      { label: '边缘缓存（有数据）', value: 180, unit: 's', file: 'worker/worker.js', code: 'result.ac.length ? 180 : 30' },
      { label: '边缘缓存（空结果）', value: 30, unit: 's', file: 'worker/worker.js', code: 'result.ac.length ? 180 : 30' },
      { label: '航迹写入节流', value: 600000, unit: 'ms', file: 'worker/TrailHub.js', code: 'TRAIL_CELL_THROTTLE_MS = 600000' },
      { label: '航迹保留', value: 6, unit: 'h', file: 'worker/TrailHub.js', code: 'TRAIL_RETENTION_MS = 6 * 3600e3' },
      { label: '每架飞机的轨迹点数', value: 60, unit: '点', file: 'worker/TrailHub.js', code: 'TRAIL_MAX_POINTS_PER_PLANE = 60' },
    ],
  },
  {
    id: 'adsb-fi',
    name: 'adsb.fi 社区航班数据',
    url: 'https://adsb.fi',
    modules: ['flight'],
    access: 'Worker 代理（备源）',
    realtime: 'poll',
    refresh: '与主源共用同一个 Worker 请求：主源可重试失败后第二窗口并行重试主源 + adsb.fi，4xx/429、主源空数组或坏响应时尝试备源；缓存与主源相同',
    fallback: '两源都无有效数据时：均失败返回 502；有源成功但为空返回 200 空结果并标来源 none（前端不显示来源名），前端保留上一份航班',
    endpoints: [
      { via: 'upstream', url: 'https://opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{dist}', file: 'worker/worker.js' },
    ],
    timings: [
      { label: '边缘缓存（有数据）', value: 180, unit: 's', file: 'worker/worker.js', code: 'result.ac.length ? 180 : 30' },
      { label: '边缘缓存（空结果）', value: 30, unit: 's', file: 'worker/worker.js', code: 'result.ac.length ? 180 : 30' },
    ],
  },
  {
    id: 'adsbdb',
    name: 'adsbdb 航线数据库',
    url: 'https://www.adsbdb.com',
    modules: ['flight'],
    access: '浏览器直连优先，Worker 代理兜底',
    realtime: 'ondemand',
    refresh: '选中飞机时查询一次；Worker 缓存 24 小时',
    fallback: '直连失败改走 Worker；查不到航线（包机、公务机、军机）时静默',
    endpoints: [
      { via: 'direct', url: 'https://api.adsbdb.com/v0/callsign/{callsign}', file: 'src/hooks/useFlights.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/route?callsign={callsign}', file: 'src/hooks/useFlights.js' },
      { via: 'upstream', url: 'https://api.adsbdb.com/v0/callsign/{callsign}', file: 'worker/worker.js' },
    ],
    timings: [
      { label: 'Worker 缓存', value: 86400, unit: 's', file: 'worker/worker.js', code: 'callsign/${cs}`, 86400, ctx)' },
    ],
  },
  {
    id: 'planespotters',
    name: 'planespotters 飞机照片',
    url: 'https://www.planespotters.net',
    modules: ['flight'],
    access: 'Worker 代理（上游要求合规 UA，浏览器无法自定义）',
    realtime: 'ondemand',
    refresh: '选中飞机时查询一次；Worker 缓存 24 小时',
    fallback: '没有照片时静默',
    endpoints: [
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/photo?hex={hex}', file: 'src/hooks/useFlights.js' },
      { via: 'upstream', url: 'https://api.planespotters.net/pub/photos/hex/{hex}', file: 'worker/worker.js' },
    ],
    timings: [
      { label: 'Worker 缓存', value: 86400, unit: 's', file: 'worker/worker.js', code: 'photos/hex/${hex}`, 86400, ctx)' },
    ],
  },
  {
    id: 'celestrak',
    name: 'CelesTrak 卫星轨道数据',
    url: 'https://celestrak.org/NORAD/elements/',
    modules: ['satellite'],
    access: '构建时抓取快照随静态站分发，Worker 代理兜底',
    realtime: 'snapshot',
    refresh: 'CI 每 6 小时重建快照；前端每 2 小时检查一次，本地快照超过 6 小时才请求 Worker（Worker 缓存 TLE 2 小时、SATCAT 24 小时）',
    fallback: '本地快照过期时改用 Worker 返回的纪元更新的一份；两边都不可用时显示错误',
    endpoints: [
      { via: 'snapshot', url: '/data/active.tle', file: 'src/hooks/useSatellites.js' },
      { via: 'snapshot', url: '/data/satcat.csv', file: 'src/hooks/useSatellites.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/tle?group=active', file: 'src/hooks/useSatellites.js' },
      { via: 'worker', url: 'https://geopulse-api.guofeng.me/satcat', file: 'src/hooks/useSatellites.js' },
      { via: 'build', url: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle', file: 'scripts/tle-snapshot.mjs' },
      { via: 'build', url: 'https://celestrak.org/pub/satcat.csv', file: 'scripts/fetch-tle.mjs' },
      { via: 'upstream', url: 'https://celestrak.org/NORAD/elements/gp.php?GROUP={group}&FORMAT=tle', file: 'worker/worker.js' },
      { via: 'upstream', url: 'https://celestrak.org/pub/satcat.csv', file: 'worker/worker.js' },
    ],
    timings: [
      { label: 'CI 重建快照', value: 6, unit: 'h', file: '.github/workflows/deploy.yml', code: "cron: '15 */6 * * *'" },
      { label: '前端检查间隔', value: 2, unit: 'h', file: 'src/hooks/tleStats.js', code: 'REFRESH_MS: 2 * HOUR' },
      { label: '本地快照新鲜阈值', value: 6, unit: 'h', file: 'src/hooks/tleStats.js', code: 'FRESH_MS: 6 * HOUR' },
      { label: '非实时告警阈值', value: 24, unit: 'h', file: 'src/hooks/tleStats.js', code: 'WARN_MS: 24 * HOUR' },
      { label: '过期阈值', value: 7, unit: 'd', file: 'src/hooks/tleStats.js', code: 'EXPIRE_MS: 7 * DAY' },
      { label: 'SGP4 全量推算间隔', value: 1000, unit: 'ms', file: 'src/hooks/useSatellites.js', code: 'const PROP_INTERVAL = 1000' },
      { label: 'Worker TLE 缓存', value: 7200, unit: 's', file: 'worker/worker.js', code: 'FORMAT=tle`, 7200,' },
      { label: 'Worker SATCAT 缓存', value: 86400, unit: 's', file: 'worker/worker.js', code: "satcat.csv', 86400, ctx, {" },
    ],
  },
  {
    id: 'aisstream',
    name: 'aisstream 船舶 AIS 数据',
    url: 'https://aisstream.io',
    modules: ['ship'],
    access: 'Worker Durable Object 单例代理（Key 只存在 Worker secret，浏览器不直连上游）',
    realtime: 'stream',
    refresh: '上游实时推送；浏览器握手超过 10 秒未完成、Worker 上游握手超过 10 秒未完成或 30 秒没有消息就断开重连，退避约 3 秒起、每次 ×1.5、最长约 22.8 秒，连续失败超过 6 次切演示数据',
    fallback: '连续重连失败超过 6 次切到 400 艘演示船，之后要手动点右上角 ⟳ 才会重新连接',
    endpoints: [
      { via: 'worker', url: 'wss://geopulse-api.guofeng.me/ais', file: 'src/hooks/useShips.js' },
      { via: 'upstream', url: 'wss://stream.aisstream.io/v0/stream', file: 'worker/AISHub.js' },
    ],
    timings: [
      { label: '浏览器握手超时', value: 10000, unit: 'ms', file: 'src/hooks/useShips.js', code: 'SHIP_CONNECT_TIMEOUT_MS = 10000' },
      { label: 'Worker 上游握手超时', value: 10000, unit: 'ms', file: 'worker/AISHub.js', code: 'AIS_OPEN_TIMEOUT_MS = 10000' },
      { label: '无消息看门狗', value: 30000, unit: 'ms', file: 'src/hooks/useShips.js', code: '}, 30000)' },
      { label: '首次重连等待', value: 3000, unit: 'ms', file: 'src/hooks/shipBackoff.js', code: 'SHIP_RETRY_INITIAL_MS = 3000' },
      { label: '重连退避倍率', value: 1.5, unit: '倍', file: 'src/hooks/shipBackoff.js', code: 'SHIP_RETRY_FACTOR = 1.5' },
      { label: '末尾重连等待', value: 22800, unit: 'ms', file: 'src/hooks/shipBackoff.js', code: 'SHIP_RETRY_MAX_MS = 22800' },
      { label: '切到演示数据前的重连次数', value: 6, unit: '次', file: 'src/hooks/shipBackoff.js', code: 'SHIP_RETRY_LIMIT = 6' },
      { label: '船舶过期移除', value: 30, unit: 'min', file: 'src/hooks/useShips.js', code: 'const STALE_MS = 30 * 60e3' },
      { label: '演示船数量', value: 400, unit: '艘', file: 'src/hooks/useShips.js', code: 'generateShips(400, 42)' },
      { label: '上游重连退避基数', value: 2000, unit: 'ms', file: 'worker/AISHub.js', code: 'const RECONNECT_MIN = 2000' },
      { label: '上游重连退避上限', value: 30000, unit: 'ms', file: 'worker/AISHub.js', code: 'const RECONNECT_MAX = 30000' },
    ],
  },
]

export const DATA_SOURCES = freezeDeep(SOURCE_LIST)

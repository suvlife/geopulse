# GeoPulse 🌐

**台风 · 地震 · 航班 · 卫星 · 船舶 五合一实时追踪可视化平台**

一个纯前端 + 边缘计算的开源实时追踪站:台风路径与多机构预报、全球地震监测、类 Flightradar24 的航班追踪、3D 地球卫星星座、全球船舶 AIS 实时流,全部基于**免费数据源**构建。

**🔗 在线访问:https://geopulse.guofeng.me**

![React](https://img.shields.io/badge/React-18-61dafb?logo=react) ![Vite](https://img.shields.io/badge/Vite-5-646cff?logo=vite) ![MapLibre](https://img.shields.io/badge/MapLibre%20GL-6-396cb2) ![deck.gl](https://img.shields.io/badge/deck.gl-9-9146ff) ![satellite.js](https://img.shields.io/badge/satellite.js-SGP4-2ea44f) ![Cloudflare](https://img.shields.io/badge/Cloudflare-Pages%20%2B%20Workers%20%2B%20KV%20%2B%20DO-f38020?logo=cloudflare)

---

## 功能

### 🌀 台风追踪(实时)
- **实时活跃台风**:自动获取当前编号台风(数据同源于浙江水利厅台风路径系统),无活跃台风时回看近期台风(标注"已停编"),数据源全挂时降级演示数据(明确标注)
- 观测路径按**强度六级色标**着色:热带低压 → 热带风暴 → 强热带风暴 → 台风 → 强台风 → 超强台风
- **非对称风圈**:7/10/12 级风圈按东北/东南/西南/西北四象限半径绘制真实形状
- **多机构预报对比**:中央气象台/日本气象厅/美国 JTWC/香港天文台/韩国气象厅/台湾气象署(数据源提供哪家显示哪家),虚线路径可逐家开关
- **路径回放**:时间轴拖动 + 播放(1x/2x/4x),点击任意轨迹点跳转到该时刻(风圈/指标同步)
- **城市波及倒计时**:基于预报路径计算沿海重点城市最近距离与预计影响时间
- 中心风速/气压/风力等级/移速指标卡 + 分类应急指南(居家/出行/断电断网)

### 🌍 地震监测(全球)
- **USGS 实时数据**:24 小时 / 7 天 / 30 天三档,2 分钟自动刷新
- 震级气泡(大小=震级)+ 双色彩模式:按**震级**(绿→紫)或按**震源深度**(暖=浅源,冷=深源)
- **热力图模式**一键切换;24h 内 M4.5+ 地震**脉冲扩散动画**
- 最小震级滑杆筛选、最新地震列表点击定位、海啸预警标记
- 统计卡:总数 / 最大震级 / M5+ 数量 / 最近一次时间

### ✈️ 航班追踪(类 Flightradar24)
- 默认**北京视角**起始,视野中心 463km 半径实时航班,**60 秒刷新(Worker 边缘缓存 180 秒)**,拖动地图自动加载新区域
- 飞机图标**按真实航向旋转**、按**飞行高度着色**(地面灰 → 低空黄 → 3km 绿 → 6km 蓝 → 9km 紫 → 12km+ 品红)
- **点击飞机查看完整档案**:
  - 真实**飞机照片**(planespotters.net,带摄影师署名,点击看大图)
  - **航空公司 + 所属国家**(如 "Cathay Pacific (CX) · Hong Kong")
  - **起降机场卡片**:IATA 码 + 城市 + 国家
  - 高度/地速/航向/垂直速率/应答机码/ICAO24
- **航线可视化**:起飞机场 →(蓝色实线,已飞大圆航段)→ 飞机 →(灰色虚线,待飞)→ 目的机场,两端机场打点标注
- **双层航迹**:服务端 KV 持续记录(任何访客浏览过的区域自动积累历史)+ 本地轮询实时累积
- 搜索(航班号/注册号/机型)、按距离排序、紧急状态(squawk 7500/7600/7700 与 ADS-B emergency 字段)告警

### 🛰 卫星追踪(3D 地球实时演示)
- **16,000+ 在轨目标全量渲染**:CelesTrak active 全星座,3D 地球可拖拽/缩放/旋转
- **TLE 快照分发 + 纪元校验**:构建时抓取快照随静态站分发(规避 CelesTrak 对浏览器/数据中心 IP 的 403 限流);按 TLE 自身纪元判断新鲜度,6 小时定时重建,过期时面板明确标注
- **本地 SGP4 逐帧推算**:卫星逐帧连续运动(1 秒全量推算 + 帧间插值,渲染约 15fps),**时间加速 1×-1000×**,暂停/回到现在,UTC 时钟
- **10 星座分组**:星链/一网/空间站/GPS/北斗/GLONASS/伽利略/铱星/气象/其他,独立开关+实时计数
- **点击卫星看档案**:真实照片(Wikimedia Commons)+ SATCAT 档案(所属国、发射日期、轨道周期、倾角、远/近地点)+ 实时位置速度 + 完整轨道线 + 星下点覆盖圈
- 参考效果:trackthesky.com / satellitemap.space

### 🚢 船舶追踪(AIS 实时流)
- **默认马六甲海峡视角**,全球 AIS 实时位置(aisstream.io,经 Cloudflare Worker 的 Durable Object 单例代理;Key 只存在 Worker secret,浏览器不接触)
- 船舶按**真实航向旋转**、按**船型着色**(散货/油轮/集装箱/客轮/渔船/拖船)
- **国籍识别**:按 MMSI MID(ITU 分配表,约 290 个识别码)自动识别船旗国
- **多维过滤**:按船型 / 国籍 / 航速着色,独立开关过滤
- **视野过滤**:浏览器把地图视野上报给 Durable Object,只下发视野内的船舶位置(静态信息仍全网广播),减少下行流量与渲染压力
- **点击船舶看档案**:MMSI、IMO、国籍、航速、航向、目的港、载重吨、船长、实时位置
- **港口标记**:新加坡、巴生港、雅加达等主要港口(黄色锚点)
- aisstream 限流/过载时自动重连;握手成功但一直没数据也算失败,连续 6 次后回退演示数据,回退后需手动点 ⟳ 重新连接

### 通用
- 深色主题 + WebGL 高性能渲染,数千点位流畅交互
- **多源底图自动测速**:腾讯暗色(国内快)/CARTO(海外矢量)/Esri 暗灰,顶栏可手动切换并记住偏好
- **使用指南与来源说明**:地图右上角「数据来源 / 使用指南」打开指南抽屉(五模块操作说明、来源明细、常见问题);模块与指南都走 URL hash(`#/module/<id>`、`#/guide/<id>`),刷新、分享、前进后退都能回到同一处
- **移动端完整适配**:底部抽屉面板、可折叠图例、触控友好、无横向溢出

---

## 架构

```
┌────────────────────────────────────────────────┐
│  前端 (Cloudflare Pages, 纯静态)                │
│  React 18 + Vite + MapLibre GL + deck.gl 9     │
│  台风/地震/航班/船舶: MapLibre + MapboxOverlay  │
│  卫星: deck.gl _GlobeView (3D 地球)             │
│  https://geopulse.guofeng.me                   │
└──────┬─────────────────────────┬───────────────┘
       │ 直连(支持 CORS 的源)      │ 代理(CORS/UA/限流受限的源)
       ▼                         ▼
┌──────────────┐   ┌─────────────────────────────┐
│ USGS 地震     │   │  Cloudflare Worker + KV     │
│ istrongcloud │   │  + Durable Object           │
│ adsbdb 航线   │   │  geopulse-api.guofeng.me    │
│               │   │  /flights /trail /route     │
│               │   │  /photo /typhoon/* /tle     │
└──────────────┘   │  边缘缓存 + 航迹 KV + 单例WS  │
                   └─────────────────────────────┘
```

**设计要点**

- **动画与渲染分离**:脉冲/扩散动画走独立 rAF 循环直接更新 deck.gl overlay,不触发 React 重渲染;静态图层同步应用,后台标签页不受 rAF 节流影响
- **卫星 SGP4 推算**:每秒全量传播当前时刻、帧间线性插值;渲染层限到约 15fps,暂停时不推进帧,移动端限制 DPR ≤ 2
- **船舶 AIS 经 Worker 代理**:aisstream 免费账号禁止浏览器直连/客户端持有 Key;Durable Object 复用一条上游连接扇出给所有访客,无访客时自动断开上游
- **边缘缓存策略**:航班请求坐标取整到 0.5° 网格 → 相邻用户命中同一缓存(180s TTL,单网格 ≈480 次/天,控制在 adsb.lol 免费配额内),保护免费上游
- **KV 航迹"搭便车"记录**:`/flights` 缓存未命中回源时顺手把区域内的飞机位置写入 KV(600s 写节流,单网格 ≈144 写/天;只记最近 150 架、空结果不写),不产生额外上游请求
- **Durable Object 单例**:aisstream 免费账号仅 1 条并发 WebSocket,Worker 'AISHub' 全局单例扇出给所有客户端(浏览器不直连上游;连续重连失败超过 6 次回退演示数据,需手动点 ⟳ 重连)
- **多级降级**:每个数据源都有直连→代理→兜底数据的降级链(船舶 AIS 只有代理→演示数据,浏览器不直连上游),单点故障不白屏

## 数据源(全部免费;前端无需 API Key)

| 模块 | 来源 | 接入方式 | 说明 |
|---|---|---|---|
| 地震 | [USGS Earthquake Feed](https://earthquake.usgs.gov/earthquakes/feed/) | 直连 | CORS 开放,全球实时;30 天档用 M4.5+ 订阅源控制流量 |
| 台风 | data.istrongcloud.com | 直连优先,Worker 兜底 | 年度文件(跨年自动回退)+ `is_current` 筛活跃;含多机构预报与四象限风圈 |
| 航班位置 | [adsb.lol](https://api.adsb.lol) / [adsb.fi](https://adsb.fi) | Worker 代理 | 社区 ADS-B,无 CORS 头必须代理;双源互备 |
| 航线/航司 | [adsbdb](https://www.adsbdb.com) | 直连优先,Worker 兜底 | callsign → 航司/起降机场 |
| 飞机照片 | [planespotters.net](https://www.planespotters.net/photo/api) | Worker 代理(24h 缓存) | 要求 UA 携带联系方式,浏览器无法自定义 UA 必须代理 |
| 卫星 TLE | [CelesTrak](https://celestrak.org/NORAD/elements/) | **构建时快照 + Worker 兜底** | gp.php 对浏览器/数据中心 IP 限流;构建时按 TLE 纪元抓取,CI 每 6 小时重建;SATCAT 档案同方案 |
| 船舶 AIS | [aisstream.io](https://aisstream.io) | **Worker WebSocket(DO 单例)** | 需在 Worker 配置 `AIS_API_KEY` secret;浏览器不接触 Key、不直连上游 |

> ⚠️ 信息仅供参考,台风/地震请以官方预警为准;航班/船舶数据来自社区网络,不得用于运行控制。

## 快速开始

```bash
# 前端
npm install
npm run dev        # http://localhost:5188
npm test           # Vitest 单元测试(纯函数:坐标/台风解析/TLE/MMSI 等)
npm run build      # 产物 dist/,纯静态可部署到任意托管

# 数据代理 Worker(航班/台风/AIS 必需;不部署则相关功能降级为演示/直连源)
cd worker
npx wrangler kv namespace create TRAILS   # 首次:创建 KV 并把 id 填入 wrangler.toml
npx wrangler secret put AIS_API_KEY       # aisstream.io 用 GitHub 登录后可免费创建 Key
npx wrangler deploy
```

> AIS Key 只保存在 Worker secret 中。请勿把它写进前端代码或提交到仓库——aisstream 的服务条款禁止浏览器直连和公开分发 Key。
>
> AIS 排障:`curl https://geopulse-api.guofeng.me/ais/status` 返回上游连接状态(不含 Key)。若 `upstream` 为 1(已连接)但 `lastMessageAt` 为 null,说明 Key 已失效/被吊销或额度用尽,需要到 aisstream 重新生成后 `npx wrangler secret put AIS_API_KEY`;若 `lastError` 有内容,按报错处理(多为并发超限)。

自部署需要修改的常量:`src/hooks/useFlights.js`、`src/hooks/useTyphoons.js`、`src/hooks/useShips.js` 里的 API/Worker 地址指向你的域名;`index.html` 的 canonical / og:url / og:image / twitter:image / JSON-LD、`public/robots.txt`、`public/sitemap.xml` 里的域名,以及 `public/og-image.png` 上印的域名也要换成自己的(`npm run seo:smoke` 会校验这些地址是否一致;`public/_headers` 的 CSP 里还有 Worker 与底图域名)。

## 部署

- **前端**:push 到 master → GitHub Actions 自动构建并部署 Cloudflare Pages(`.github/workflows/deploy.yml`,需配置 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 两个 Secrets);工作流同时每 6 小时定时构建一次,刷新 TLE 快照
- **Worker**:改动 `worker/` 后手动 `wrangler deploy`(低频改动,未纳入 CI);AIS secret:`npx wrangler secret put AIS_API_KEY`

### 404 页面(Cloudflare Pages)

`public/404.html` 会被 Vite **原样拷贝**为产物根目录的 `dist/404.html`。public/ 下的文件不经 Vite 处理,所以它的样式必须内联、不能引用 `/assets/*`(`scripts/seo-smoke.mjs` 会检查这一点)。

- **自定义 404 页**:产物根目录存在 `404.html` 时,Cloudflare Pages 把它当作全站 404 页,任何匹配不到文件的路径都返回这份页面(Cloudflare Pages 文档 "Custom 404 page":`https://developers.cloudflare.com/pages/configuration/custom-404-page/`,2026-12-10 联网核对)。
- **会关闭 SPA 兜底**:没有顶层 `404.html` 时,Pages 假定站点是单页应用,把所有未匹配路径回落到 `/index.html` 并返回 200;一旦有了顶层 `404.html`,这个兜底即失效(文档原文:"A top-level 404.html disables the fallback")。本项目五个模块全部用 hash 路由(`/#typhoon`、`/#quake`、`/#flight`、`/#satellite`、`/#ship`),不存在路径型前端路由,因此关闭兜底不会丢任何页面,换来的是未知路径返回真正的 404。
- **线上现状(2026-12-10 实测,本次改动部署前)**:`curl -I https://geopulse.guofeng.me/nonexistent-path` 返回 `HTTP/2 200` + 首页 HTML(软 404);`/404.html`、`/robots.txt`、`/sitemap.xml` 也被兜底成 `content-type: text/html`。部署本次改动后,这三者应分别变成 404 页、`text/plain`、`application/xml`。
- **子目录 404**:如果只想让某个子目录返回 404 而不关闭全站兜底,可把 `404.html` 放进该子目录(本项目未使用)。
- **`/404.html` 会被重定向**:文档说明 Pages 会把 HTML 页面重定向到无扩展名路径(`/contact.html` → `/contact`),所以页面里不要直接链接 `/404.html`,统一链接 `/`。
- **待验证(部署后用 `curl -I` 复核,当前无法联网确认)**:
  - 顶层 404 页的响应状态码确为 404(文档只承诺"显示自定义 404 页")。
  - `/404.html` → `/404` 的重定向行为。
  - 404 响应不命中 `_headers` 里 `/` 与 `/index.html` 的规则,`Cache-Control` 走 Cloudflare 默认值。
  - 文档 "Headers sometimes added" 提到部分响应会带 `X-Robots-Tag: noindex`,是否覆盖 404 响应未确认;`404.html` 自身已声明 `<meta name="robots" content="noindex">` 兜底。

## 开发说明

- `scripts/screenshot.mjs`:puppeteer 可视化回归截图(页面含持续 WebGL 动画,截图前设置 `window.__animPaused=true`;macOS 上窗口必须真实可见,遮挡会挂起合成器导致 CDP 截图超时)
- `scripts/seo-smoke.mjs`:构建产物 SEO 冒烟检查(`npm run seo:smoke`),校验 robots.txt / sitemap.xml / 404.html / _headers / 首页 meta 以及跨文件域名一致性
- `scripts/seo-meta-check.mjs`:index.html 元信息自检(`node scripts/seo-meta-check.mjs`),校验 title / description / canonical / OG / Twitter / JSON-LD,并与 README、package.json、LICENSE、git remote 交叉核对事实
- `scripts/seo-report.mjs`:首屏资源 / `_headers` 响应头与 CSP / 可抓取性验收(`node scripts/seo-report.mjs`,`--json` 输出 JSON);当前首屏 JS 体积超出脚本预算,记为已知项(见 Roadmap)
- 调试全局:`window.__map`(MapLibre 实例)、`window.__overlay`(deck.gl overlay)
- `vite.config.js` 中通过 alias 屏蔽了 satellite.js 的 wasm worker 动态导入(`#wasm-single-thread`/`#wasm-multi-thread` → `src/utils/satellite-wasm-stub.js`),强制使用纯 JS SGP4 实现,避免浏览器打包失败
- MapLibre GL 6 通过 `new URL(..., import.meta.url)` 动态加载内部 worker,Vite 静态分析不到;`src/App.jsx` 用 `?url` 导入 `maplibre-gl-worker.mjs` 并调用 `maplibregl.setWorkerUrl()` 显式指定,否则构建产物会报 "Worker failed to load"
- 腾讯/高德底图为 GCJ-02 坐标系,与 WGS-84 数据叠加在省级缩放(z≤8)偏差 <1px 可忽略;街道级精度请切 CARTO/Esri
- AIS 船舶的船型字段在 aisstream 的 PositionReport 里常缺失,要等同船 ShipStaticData 到达后才会从"散货船"细分为集装箱/油轮等(AIS 协议特性)

## Roadmap

- [ ] 粒子风场动画(参考 windy.com)
- [ ] 卫星云图 / 雷达降水叠加层(向日葵8号、RainViewer)
- [ ] 中国地震台网(CENC)数据源
- [ ] PWA 离线缓存(断网可看最后数据 + 应急指南)
- [ ] 用户定位:距我最近的地震 / 台风到达我所在城市倒计时
- [ ] 历史台风库与相似路径检索
- [ ] 机场模式:点击机场看进出港航班列表
- [ ] 船舶:港口进出港列表、航线回放、历史轨迹
- [ ] 首屏 JS 拆包:当前入口 + MapLibre worker gzip 后约 750 KB,超出 `scripts/seo-report.mjs` 的 450 KB 上限(deck.gl / MapLibre 需按路由或按需动态导入)

## License

MIT

## 致谢

数据服务:USGS · istrongcloud · adsb.lol · adsb.fi · adsbdb · planespotters.net · CelesTrak · aisstream.io · 腾讯地图 · CARTO · Esri —— 感谢这些免费开放的数据与服务让本项目成为可能。

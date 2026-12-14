// 帮助与使用指南:总览、五篇模块指南、数据来源、常见问题。
//
// 每篇指南的 links 是它与其他内容之间的互链,共三种:
//   module → 打开应用模块,to 是 modules.js 里的 id
//   guide  → 另一篇指南,to 是本文件的 id;两篇指南必须互相链接(测试会校验双向)
//   source → 外部数据源,to 是 sources.js 里的 id
// label 是链接的可访问名称:必须包含目标名称(模块标签 / 指南标题 / 数据源名称),
// 不能用“点击这里”“详情”这类看不出目标的泛称。
//
// 正文是面向用户的文案,遵循 src/copy.js 的约定:中文句子用全角标点,
// 中文与英文、数字之间留一个空格;数据状态只用 copy.js 词汇表里的词。
import { freezeDeep } from './freeze.js'

const GUIDE_LIST = [
  {
    id: 'overview',
    title: 'GeoPulse 使用指南',
    module: null,
    summary: 'GeoPulse 把台风、地震、航班、卫星、船舶五类实时追踪放在同一张地图里，数据全部来自公开免费来源。本指南说明每个模块怎么用、数据从哪来、出问题怎么排查。',
    sections: [
      {
        heading: '五个模块',
        items: [
          '台风追踪：当前台风的观测路径、强度、风圈、多机构预报和沿海城市波及倒计时。',
          '地震监测：全球最近 24 小时、7 天或 30 天的地震，可按震级或深度着色，也可切换热力图。',
          '航班追踪：地图视野内的实时航班，点击飞机查看照片、航司、起降机场和航路。',
          '卫星追踪：3D 地球上的在轨卫星，支持时间加速、星座分组和卫星档案。',
          '船舶追踪：全球船舶的 AIS 实时位置，可按船型、国籍、航速着色和过滤。',
        ],
      },
      {
        heading: '通用操作',
        items: [
          '顶栏标签切换模块；右上角下拉框切换底图，选择会被记住。',
          '右上角的 ⟳ 立即刷新当前模块；绿点旁边的文字显示最近一次更新时间。',
          '地图底部的图例说明颜色含义；手机上图例默认折叠，点击展开。',
          '手机上面板贴底显示，可以上下滚动；地图支持触控拖动和缩放。',
        ],
      },
      {
        heading: '使用须知',
        items: [
          '免费数据源可能限流、延迟或中断，面板会标注数据状态（实时、演示数据、已过期等）。',
          '台风、地震信息仅供参考，请以气象部门和地震部门的官方预警为准。',
          '航班、船舶数据来自社区网络，不得用于运行控制或导航。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'typhoon', label: '打开台风追踪' },
      { kind: 'module', to: 'quake', label: '打开地震监测' },
      { kind: 'module', to: 'flight', label: '打开航班追踪' },
      { kind: 'module', to: 'satellite', label: '打开卫星追踪' },
      { kind: 'module', to: 'ship', label: '打开船舶追踪' },
      { kind: 'guide', to: 'typhoon', label: '台风追踪使用指南' },
      { kind: 'guide', to: 'quake', label: '地震监测使用指南' },
      { kind: 'guide', to: 'flight', label: '航班追踪使用指南' },
      { kind: 'guide', to: 'satellite', label: '卫星追踪使用指南' },
      { kind: 'guide', to: 'ship', label: '船舶追踪使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
    ],
  },
  {
    id: 'typhoon',
    title: '台风追踪使用指南',
    module: 'typhoon',
    summary: '查看当前台风的观测路径、强度、风圈和多机构预报，以及沿海重点城市的预计受影响时间。',
    sections: [
      {
        heading: '看懂地图',
        items: [
          '实线是已观测路径，虚线是各机构的预报路径，虚线颜色对应机构。',
          '黄、橙、红三圈分别是 7 级、10 级、12 级风圈，按东北、东南、西南、西北四个象限画出各自的半径。',
          '路径颜色表示强度，共六级：热带低压、热带风暴、强热带风暴、台风、强台风、超强台风。',
        ],
      },
      {
        heading: '面板功能',
        items: [
          '指标卡显示中心风速、中心气压、风力等级和移速。',
          '路径回放：点 ▶ 播放，拖动时间轴或点击轨迹点查看任一时刻；倍速按钮在 1x、2x、4x 之间切换。',
          '预报机构对比：停在最新位置时，可以逐家开关各机构的预报路径，数据源提供哪家就显示哪家。',
          '城市波及倒计时：列出预报路径 320 公里内的沿海重点城市，以及最近距离和预计影响时间。',
          '应急指南：居家防护、出行安全、断电断网三类建议。',
        ],
      },
      {
        heading: '数据说明',
        items: [
          '数据每 5 分钟自动刷新；没有活跃台风时回看最近两个已停编的台风，面板标注“已停编”。',
          '数据源不可用时显示演示数据，面板标注“演示数据”，不能据此判断实际情况。',
          '预报本身有不确定性，各机构路径分歧越大，越要留意官方预警。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'typhoon', label: '打开台风追踪' },
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'quake', label: '地震监测使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'istrongcloud', label: 'istrongcloud 台风路径数据接口' },
    ],
  },
  {
    id: 'quake',
    title: '地震监测使用指南',
    module: 'quake',
    summary: '浏览全球最近 24 小时、7 天或 30 天的地震记录，按震级或深度着色，点击列表定位震中。',
    sections: [
      {
        heading: '筛选与着色',
        items: [
          '时间范围有 24 小时、7 天、30 天三档；30 天档只包含 M4.5 及以上的地震。',
          '最小震级滑杆：只显示达到所选震级的地震。',
          '按震级着色或按深度着色：浅源偏暖色，深源偏冷色；圆圈越大表示震级越高。',
          '热力图：改用密度热力图，适合看地震带的分布。',
        ],
      },
      {
        heading: '查看详情',
        items: [
          '点击列表或地图上的圆圈，地图会移到震中，面板显示时间、深度和 USGS 详情页链接。',
          '最近 24 小时内 M4.5 及以上的地震带有扩散动画。',
          '“位于海啸预警区”表示震中位于可能受海啸影响的区域，不代表已经发布海啸预警。',
        ],
      },
      {
        heading: '数据说明',
        items: [
          '数据来自 USGS 地震订阅源，每 2 分钟自动刷新；页面在后台时不轮询，回到前台会立即补一次。',
          '列表最多显示最近 100 条；刷新失败时保留上一份数据并提示错误。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'quake', label: '打开地震监测' },
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'typhoon', label: '台风追踪使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'usgs', label: 'USGS 地震数据订阅源' },
    ],
  },
  {
    id: 'flight',
    title: '航班追踪使用指南',
    module: 'flight',
    summary: '查看地图视野内的实时航班，点击飞机查看照片、航司、起降机场和航路。',
    sections: [
      {
        heading: '怎么看',
        items: [
          '首次进入默认以北京为中心；飞机按真实航向旋转，颜色表示飞行高度，灰色表示在地面。',
          '数据覆盖视野中心约 463 公里（250 海里）半径，地图上的虚线圈标出范围；拖动地图会自动加载新区域。',
          '每 60 秒自动刷新；超过 3 分钟没有更新的位置不会显示。',
        ],
      },
      {
        heading: '点击飞机',
        items: [
          '详情卡显示航班号、机型、注册号、高度、地速、航向、垂直速率、应答机码和 ICAO24 地址。',
          '有公开航线时显示航司、起降机场和城市；蓝色实线是已飞航段，灰色虚线是待飞航段。',
          '照片来自 planespotters.net，右下角标注摄影师。',
          '包机、公务机和军机通常查不到公开航线，面板会提示未查询到航线信息。',
          '出现紧急状态（应答机 7500、7600、7700 等）时，详情卡会给出告警。',
        ],
      },
      {
        heading: '搜索与排序',
        items: [
          '搜索框支持航班号、注册号和机型；列表按到视野中心的距离由近到远排序，最多显示 100 架。',
        ],
      },
      {
        heading: '数据说明',
        items: [
          '位置数据来自 adsb.lol 和 adsb.fi 社区 ADS-B 网络，覆盖取决于当地志愿接收站的密度。',
          '航迹由服务端记录和本地轮询累积两部分组成，选中飞机后合并显示。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'flight', label: '打开航班追踪' },
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'ship', label: '船舶追踪使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'adsb-lol', label: 'adsb.lol 社区航班数据（主源）' },
      { kind: 'source', to: 'adsb-fi', label: 'adsb.fi 社区航班数据（备源）' },
      { kind: 'source', to: 'adsbdb', label: 'adsbdb 航线数据库' },
      { kind: 'source', to: 'planespotters', label: 'planespotters 飞机照片' },
    ],
  },
  {
    id: 'satellite',
    title: '卫星追踪使用指南',
    module: 'satellite',
    summary: '在 3D 地球上查看上万颗在轨卫星的实时位置，支持时间加速、星座分组和卫星档案。',
    sections: [
      {
        heading: '操作 3D 地球',
        items: [
          '拖拽旋转，滚轮或双指缩放；点击任意卫星查看档案。',
          '时间控制：暂停，或按 1×、10×、60×、300×、1000× 加速，点“现在”回到当前时刻；这一栏右侧显示 UTC 时间。',
          '星座分组：星链、一网、空间站、GPS、北斗、格洛纳斯、伽利略、铱星、气象、其他，可以逐组开关。',
          '搜索框支持卫星名称和 NORAD 编号，例如 ISS、STARLINK-1008。',
        ],
      },
      {
        heading: '卫星档案',
        items: [
          '详情卡显示经纬度、高度、NORAD 编号、轨道速度和轨道类型。',
          '有档案数据时显示所属方、发射日期、轨道周期、倾角、远地点和近地点；部分卫星有照片。',
          '选中卫星后会画出完整轨道线和星下点覆盖圈，覆盖圈可以在面板里关闭。',
        ],
      },
      {
        heading: '数据说明',
        items: [
          '轨道数据是 TLE 快照，位置由浏览器本地用 SGP4 模型推算，不是实时观测值。',
          '面板顶部标注数据状态：CelesTrak · 实时（星历在 24 小时内，会附「N 小时前」的细节）、CelesTrak · 非实时（星历超过 24 小时未更新）或 CelesTrak · 已过期（超过 7 天）；过期时低轨卫星位置误差可能很大。',
          '后台更新失败不会改变徽标：只要星历仍在 24 小时内就标「实时」，失败原因只作为面板里的来源备注（例如「后台更新失败：上游返回 HTTP 错误」）；点右上角 ⟳ 可强制重新获取。',
          '上游不可用时改用站点构建快照兜底，面板会如实注明数据来自快照副本；个别纪元异常的记录会被隔离并单独说明，不影响整体数据状态。',
          '卫星列表最多显示 300 颗，可以用搜索缩小范围。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'satellite', label: '打开卫星追踪' },
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'celestrak', label: 'CelesTrak 卫星轨道数据' },
    ],
  },
  {
    id: 'ship',
    title: '船舶追踪使用指南',
    module: 'ship',
    summary: '查看全球船舶的 AIS 实时位置，按船型、国籍、航速着色和过滤，点击船舶查看档案。',
    sections: [
      {
        heading: '怎么看',
        items: [
          '首次进入默认显示马六甲海峡；船头朝向表示航向，颜色默认表示船型。',
          '黄色锚点是主要港口，包括新加坡、巴生港、丹戎帕拉帕斯、雅加达、苏腊巴亚、仰光、曼谷和胡志明。',
          '只下发当前视野内的船舶位置，拖动地图后会加载新区域的船。',
        ],
      },
      {
        heading: '过滤与搜索',
        items: [
          '着色方式可以切换为按国籍或按航速。',
          '船型过滤：散货船、油轮、集装箱船、客轮、渔船、拖船、其他，可以逐类开关。',
          '国籍过滤：点击某个国家只看该国的船，再点一次取消。',
          '搜索框支持船名和 MMSI。',
        ],
      },
      {
        heading: '档案与数据说明',
        items: [
          '点击船舶显示 MMSI、IMO、国籍、航速、航向、目的港、船长和实时位置；载重吨为演示船舶的模拟字段，实时 AIS 未提供时显示“—”。',
          '国籍按 MMSI 前三位（MID）识别船旗国；船型要等船舶的静态信息到达后才会细分，刚出现的船可能暂时显示为“其他”。',
          '实时流连续重连失败超过 6 次后，会切换为基于真实航道的演示数据，面板会明确标注；点 ⟳ 重新连接。',
          '数据来自 aisstream.io，经边缘代理转发，浏览器不保存任何密钥。',
        ],
      },
    ],
    links: [
      { kind: 'module', to: 'ship', label: '打开船舶追踪' },
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'flight', label: '航班追踪使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'aisstream', label: 'aisstream 船舶 AIS 数据' },
    ],
  },
  {
    id: 'data-sources',
    title: '数据来源与免责声明',
    module: null,
    // 来源明细表由 HelpPanel 用 sources.js 的登记信息渲染(接入方式 / 刷新 / 降级)
    showSources: true,
    summary: 'GeoPulse 的数据源全部是公开免费的，前端不需要任何 API Key。下面列出每个模块的数据来源、接入方式和局限。',
    sections: [
      {
        heading: '数据源一览',
        items: [
          '台风：istrongcloud 年度文件，含多机构预报和四象限风圈；浏览器直连优先，边缘代理兜底。',
          '地震：USGS 地震订阅源，全球实时。',
          '航班：位置来自 adsb.lol 和 adsb.fi 社区 ADS-B 网络，航线来自 adsbdb，照片来自 planespotters.net。',
          '卫星：CelesTrak 的 TLE 轨道数据和 SATCAT 档案。',
          '船舶：aisstream.io 的 AIS 实时流，经边缘代理转发。',
          '底图：腾讯地图、CARTO、Esri、高德，启动时自动测速，选最快的深色底图。',
        ],
      },
      {
        heading: '局限',
        items: [
          '免费数据源可能限流、延迟或中断；每个模块都有降级方案，面板会标注数据状态。',
          '社区 ADS-B 和 AIS 数据覆盖不均，偏远地区和海上可能没有数据。',
        ],
      },
      {
        heading: '免责声明',
        items: [
          '台风、地震信息仅供参考，请以气象部门和地震部门的官方预警为准。',
          '航班、船舶数据来自社区网络，不得用于运行控制或导航。',
        ],
      },
    ],
    links: [
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'typhoon', label: '台风追踪使用指南' },
      { kind: 'guide', to: 'quake', label: '地震监测使用指南' },
      { kind: 'guide', to: 'flight', label: '航班追踪使用指南' },
      { kind: 'guide', to: 'satellite', label: '卫星追踪使用指南' },
      { kind: 'guide', to: 'ship', label: '船舶追踪使用指南' },
      { kind: 'guide', to: 'faq', label: '常见问题排查' },
      { kind: 'source', to: 'istrongcloud', label: 'istrongcloud 台风路径数据接口' },
      { kind: 'source', to: 'usgs', label: 'USGS 地震数据订阅源' },
      { kind: 'source', to: 'adsb-lol', label: 'adsb.lol 社区航班数据（主源）' },
      { kind: 'source', to: 'adsb-fi', label: 'adsb.fi 社区航班数据（备源）' },
      { kind: 'source', to: 'adsbdb', label: 'adsbdb 航线数据库' },
      { kind: 'source', to: 'planespotters', label: 'planespotters 飞机照片' },
      { kind: 'source', to: 'celestrak', label: 'CelesTrak 卫星轨道数据' },
      { kind: 'source', to: 'aisstream', label: 'aisstream 船舶 AIS 数据' },
    ],
  },
  {
    id: 'faq',
    title: '常见问题排查',
    module: null,
    summary: '数据不更新、显示演示数据、底图太慢或地图空白时，先按这里的方法排查。',
    sections: [
      {
        heading: '数据与刷新',
        items: [
          '面板标注“演示数据”：当前数据源不可用，已经降级为演示数据；点 ⟳ 重试。',
          '长时间显示“加载中…”：先检查网络；部分数据源需要等待边缘代理返回，首次加载会慢一些。',
          '数据没有变化：各模块按固定间隔自动刷新（地震 2 分钟、台风 5 分钟、航班 1 分钟），也可以点 ⟳ 立即刷新。',
        ],
      },
      {
        heading: '底图',
        items: [
          '底图空白或很慢：在右上角下拉框切换底图，腾讯暗色在国内通常最快，CARTO 和 Esri 在海外更稳。',
          '腾讯、高德底图使用 GCJ-02 坐标，街道级缩放下与数据有偏移；需要高精度时切换到 CARTO 或 Esri。',
        ],
      },
      {
        heading: '船舶与卫星',
        items: [
          '船舶显示“演示数据”：实时流连续重连失败，可能是上游服务繁忙，或自部署时边缘代理没有配置 AIS 密钥；稍后点 ⟳ 重试。',
          '卫星面板显示“非实时”或“已过期”：轨道数据快照长时间没有更新，位置误差会变大；点 ⟳ 重新获取。',
        ],
      },
      {
        heading: '手机',
        items: [
          '手机上地图被面板挡住：面板贴底显示，向上滑动可以滚动面板内容；图例默认折叠。',
        ],
      },
    ],
    links: [
      { kind: 'guide', to: 'overview', label: 'GeoPulse 使用指南' },
      { kind: 'guide', to: 'typhoon', label: '台风追踪使用指南' },
      { kind: 'guide', to: 'quake', label: '地震监测使用指南' },
      { kind: 'guide', to: 'flight', label: '航班追踪使用指南' },
      { kind: 'guide', to: 'satellite', label: '卫星追踪使用指南' },
      { kind: 'guide', to: 'ship', label: '船舶追踪使用指南' },
      { kind: 'guide', to: 'data-sources', label: '数据来源与免责声明' },
    ],
  },
]

export const GUIDES = freezeDeep(GUIDE_LIST)

// 语义层回归测试:标题层级 / landmark / 导航可抓取性 / 锚点
// 运行:npx vitest run tests/seo-semantics.test.js
//
// 面板与图例是纯展示组件,用 react-dom/server 渲染成真实 HTML 再解析断言。
// App 外壳依赖 maplibre-gl / deck.gl,Node 下无法直接渲染,改为对 App.jsx 源码做结构断言。
// 不新增依赖:HTML 解析用下面的最小解析器(React 静态标记格式规整:无注释、无脚本/样式裸文本)。
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync, readdirSync } from 'node:fs'
import TyphoonPanel from '../src/components/TyphoonPanel.jsx'
import QuakePanel from '../src/components/QuakePanel.jsx'
import FlightPanel from '../src/components/FlightPanel.jsx'
import ShipPanel from '../src/components/ShipPanel.jsx'
import SatellitePanel from '../src/components/SatellitePanel.jsx'
import Legend from '../src/components/Legend.jsx'
import { buildSampleTyphoon } from '../src/data/sampleTyphoon.js'
import { SITE } from '../src/content/index.js'

// SatellitePanel / Legend 只取分组配色与名称;真实模块会拉起 deck.gl,这里换成最小桩
vi.mock('../src/layers/satelliteLayers.js', () => ({
  GROUP_COLORS: { starlink: [91, 192, 235], stations: [255, 255, 255], gps: [61, 220, 151], others: [160, 165, 185] },
  GROUP_LABELS: { starlink: '星链 Starlink', stations: '空间站', gps: 'GPS', others: '其他 Others' },
}))

// ── 最小 HTML 解析器 ─────────────────────────────────────────
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
// React 只会转义出这五种实体(&#x27; 为十六进制数字实体)
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, code) => {
    const named = NAMED_ENTITIES[code.toLowerCase()]
    if (named) return named
    const hex = code[1] === 'x' || code[1] === 'X'
    return String.fromCodePoint(parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10))
  })
}

function parseAttrs(text) {
  const attrs = {}
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(text)) !== null) attrs[m[1]] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  return attrs
}

function parseHTML(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null }
  const stack = [root]
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g
  let last = 0
  let m
  while ((m = re.exec(html)) !== null) {
    if (m.index > last) {
      const text = decodeEntities(html.slice(last, m.index))
      if (text.trim()) stack[stack.length - 1].children.push({ tag: '#text', text, parent: stack[stack.length - 1] })
    }
    last = re.lastIndex
    const [, closing, tag, attrText] = m
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break }
      }
      continue
    }
    const parent = stack[stack.length - 1]
    const node = { tag, attrs: parseAttrs(attrText), children: [], parent }
    parent.children.push(node)
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(attrText)) stack.push(node)
  }
  return root
}

function walk(node, visit) {
  visit(node)
  // #text 文本节点没有 children 数组,必须跳过,否则遍历到文本就抛 TypeError
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(root, pred) {
  const out = []
  walk(root, (n) => { if (n.tag !== '#text' && pred(n)) out.push(n) })
  return out
}

function byTag(root, tag) {
  return findAll(root, (n) => n.tag === tag)
}

function headingsOf(root) {
  return findAll(root, (n) => /^h[1-6]$/.test(n.tag))
}

function textOf(node) {
  let out = ''
  walk(node, (n) => { if (n.tag === '#text') out += n.text })
  return out
}

function hasAncestor(node, tag) {
  for (let p = node.parent; p; p = p.parent) if (p.tag === tag) return true
  return false
}

function render(Component, props) {
  return parseHTML(renderToStaticMarkup(createElement(Component, props)))
}

// ── 固定数据 ─────────────────────────────────────────────────
const NOW = Date.UTC(2026, 9, 24, 0, 0)
const noop = () => {}

const typhoon = buildSampleTyphoon(NOW)
const typhoonProps = {
  typhoons: [typhoon], activeId: typhoon.id, setActiveId: noop,
  typhoon, timeIdx: typhoon.track.length - 1, setTimeIdx: noop,
  playing: false, setPlaying: noop, speed: 2, setSpeed: noop,
  agencies: {}, setAgencies: noop, source: 'live', error: null, now: NOW,
}

const quakes = [
  { id: 'q1', mag: 5.2, place: '台湾花莲以东海域', time: NOW - 3600e3, depth: 12.3, url: 'https://earthquake.usgs.gov/earthquakes/eventpage/q1', tsunami: false, coord: [122, 24] },
  { id: 'q2', mag: 3.1, place: '日本本州东岸近海', time: NOW - 7200e3, depth: 40, url: 'https://earthquake.usgs.gov/earthquakes/eventpage/q2', tsunami: false, coord: [141, 38] },
]
const quakeProps = {
  quakes, params: { range: 'day', minMag: 0, colorBy: 'mag', heatmap: false }, setParams: noop,
  selected: quakes[0], onSelect: noop, loading: false, error: null, now: NOW,
}

const flights = [
  { hex: 'abc123', callsign: 'CCA123', reg: 'B-1234', type: 'A320', altM: 10500, speedKmh: 820, onGround: false, distKm: 120, track: 45, vrateMs: -2, squawk: '1200', time: NOW - 3000, coord: [116.5, 40] },
]
const flightProps = {
  flights, selected: flights[0].hex, onSelect: noop,
  flightInfo: {
    route: {
      airline: '中国国际航空', airlineIata: 'CA',
      origin: { iata: 'PEK', city: '北京', country: '中国' },
      destination: { iata: 'SHA', city: '上海', country: '中国' },
    },
    photo: { src: 'https://example.com/cca123.jpg', link: 'https://www.planespotters.net/photo/1', photographer: 'Someone' },
  },
  loading: false, error: null, updatedAt: NOW, source: 'adsb.lol', now: NOW,
}

const ships = [
  { id: 's1', name: '示例轮', mmsi: 563123400, imo: 9123456, country: '新加坡', type: 'container', speedKnots: 12.3, bearing: 120, dest: '新加坡', dwt: 50000, length: 220, coord: [103.8, 1.2] },
]
const shipProps = {
  ships, selected: ships[0], onSelect: noop, mode: 'live', error: null, source: 'aisstream',
  colorBy: 'type', setColorBy: noop, visibleTypes: {}, setVisibleTypes: noop,
  visibleCountries: new Set(), setVisibleCountries: noop,
  simSpeed: 60, setSimSpeed: noop, resetSim: noop, simTimeRef: { current: { time: NOW } },
}

const satellites = [
  { id: 'sat1', name: 'ISS (ZARYA)', norad: '25544', group: 'stations', lon: 116.4, lat: 39.9, alt: 420000 },
]
const satelliteProps = {
  satellites,
  satinfo: new Map([['25544', { owner: 'ISS', launch: '1998-11-20', period: 92.9, inclination: 51.6, apogee: 422, perigee: 414 }]]),
  selected: satellites[0], onSelect: noop, visibleGroups: {}, setVisibleGroups: noop,
  speed: 1, setTimeSpeed: noop, resetTime: noop, simTimeRef: { current: { time: NOW } },
  showFootprint: true, setShowFootprint: noop,
  loading: false, progress: 1, error: null, updatedAt: NOW, tleAge: 3600e3, tleWarn: false, tleExpired: false,
}

// 键顺序与 App.jsx 中 MODES 一致
const panels = {
  typhoon: render(TyphoonPanel, typhoonProps),
  quake: render(QuakePanel, quakeProps),
  flight: render(FlightPanel, flightProps),
  satellite: render(SatellitePanel, satelliteProps),
  ship: render(ShipPanel, shipProps),
}

// 面板标题为 h2(全页唯一的 h1 在 App 头部),小节标题为 h3
const OUTLINES = {
  typhoon: { levels: [2, 3, 3, 3, 3, 3], texts: ['台风追踪', '巴威', '路径回放', '预报机构对比', '城市波及倒计时', '应急指南'] },
  quake: { levels: [2, 3], texts: ['全球地震监测', '最新地震'] },
  flight: { levels: [2, 3], texts: ['实时航班', '附近航班'] },
  satellite: { levels: [2, 3, 3, 3, 3], texts: ['卫星追踪', '时间控制', '星座分组', '档案', '卫星列表'] },
  ship: { levels: [2, 3, 3, 3, 3], texts: ['船舶追踪', '着色方式', '船型过滤', '国籍过滤', '船舶列表'] },
}

// ── App 外壳:源码结构 ────────────────────────────────────────
const appSrc = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const componentFiles = readdirSync(new URL('../src/components/', import.meta.url)).filter((f) => f.endsWith('.jsx'))
const allSrc = [appSrc, ...componentFiles.map((f) => readFileSync(new URL(`../src/components/${f}`, import.meta.url), 'utf8'))].join('\n')
const navSrc = appSrc.match(/<nav[\s\S]*?<\/nav>/)[0]
const headerSrc = appSrc.match(/<header[\s\S]*?<\/header>/)[0]
const modesBlock = appSrc.match(/const MODES = \[([\s\S]*?)\n\]/)[1]
const modeIds = [...modesBlock.matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1])

// ── 标题层级 ─────────────────────────────────────────────────
describe('标题层级', () => {
  it.each(Object.keys(OUTLINES))('%s 面板:h2 面板标题 → h3 小节,层级与顺序固定', (mode) => {
    const hs = headingsOf(panels[mode])
    expect(hs.map((h) => Number(h.tag[1]))).toEqual(OUTLINES[mode].levels)
    OUTLINES[mode].texts.forEach((text, i) => expect(textOf(hs[i])).toContain(text))
  })

  it.each(Object.keys(OUTLINES))('%s 模式:整页标题(h1 品牌 → 面板 → 图例)不跳级', (mode) => {
    const levels = [1, ...OUTLINES[mode].levels, 2]
    expect(levels.filter((l) => l === 1)).toHaveLength(1)
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i] - levels[i - 1]).toBeLessThanOrEqual(1)
    }
  })

  it('台风数据未到达时,面板标题仍是 h2,#typhoon 锚点已存在', () => {
    const tree = render(TyphoonPanel, { ...typhoonProps, typhoons: [], activeId: null, typhoon: null, timeIdx: 0 })
    expect(tree.children[0].attrs.id).toBe('typhoon')
    expect(headingsOf(tree).map((h) => h.tag)).toEqual(['h2'])
  })

  it('全站只有一个 h1,在 header 的品牌区,含站名与五个模块', () => {
    expect(allSrc.match(/<h1[\s>]/g)).toHaveLength(1)
    // 品牌文案由内容组的 SITE 提供(菜单是数据),这里锁定它确实渲染进唯一的 h1
    expect(headerSrc).toMatch(/<h1 className="brand">[\s\S]*?<\/h1>/)
    expect(headerSrc).toContain('{SITE.name}')
    expect(headerSrc).toContain('{SITE.tagline}')
    expect(SITE.name).toBe('GeoPulse')
    expect(SITE.tagline).toContain('台风')
  })
})

// ── landmark ─────────────────────────────────────────────────
describe('landmark', () => {
  it.each(Object.entries(panels))('%s 面板是带名称的 section,由自己的 h2 命名', (mode, tree) => {
    const section = tree.children[0]
    expect(section.tag).toBe('section')
    // UI 组在 section 上挂了状态修饰类(gp-panel / is-stale / is-degraded / gp-panel-collapsed),
    // 只要仍带 panel 这个基类即可,不能要求类名恰好等于 "panel"
    expect(section.attrs.class).toMatch(/(^|\s)panel(\s|$)/)
    expect(section.attrs.id).toBe(mode)
    expect(section.attrs['aria-labelledby']).toBe(`${mode}-title`)
    const h2 = byTag(section, 'h2')
    expect(h2).toHaveLength(1)
    expect(h2[0].attrs.id).toBe(`${mode}-title`)
    // 页面级 landmark 只属于 App 外壳
    expect(byTag(section, 'header')).toHaveLength(0)
    expect(byTag(section, 'nav')).toHaveLength(0)
    expect(byTag(section, 'main')).toHaveLength(0)
  })

  it.each(['typhoon', 'flight', 'satellite', 'ship'])('%s 面板的数据说明是 section 内的 footer', (mode) => {
    const footers = byTag(panels[mode], 'footer')
    expect(footers).toHaveLength(1)
    expect(footers[0].attrs.class).toBe('foot-note')
    expect(hasAncestor(footers[0], 'section')).toBe(true)
  })

  it('quake 面板没有 footer', () => {
    expect(byTag(panels.quake, 'footer')).toHaveLength(0)
  })

  it.each(['typhoon', 'quake', 'flight', 'satellite', 'ship'])('%s 模式:图例是带 h2 标题的 section', (mode) => {
    const section = render(Legend, { mode, colorBy: 'mag' }).children[0]
    expect(section.tag).toBe('section')
    expect(section.attrs.class).toBe('legend')
    expect(section.attrs['aria-labelledby']).toBe('legend-title')
    const hs = headingsOf(section)
    expect(hs.map((h) => h.tag)).toEqual(['h2'])
    expect(hs[0].attrs.id).toBe('legend-title')
  })

  it('App 外壳:header / nav / main 各一个,nav 在 header 内,main 在 header 外', () => {
    expect(allSrc.match(/<header[\s>]/g)).toHaveLength(1)
    expect(allSrc.match(/<nav[\s>]/g)).toHaveLength(1)
    expect(allSrc.match(/<main[\s>]/g)).toHaveLength(1)
    expect(headerSrc).toContain('<nav')
    expect(headerSrc).not.toContain('<main')
    // UI 组的跳转链接要求 main 自身是 #gp-main 落点,所以 main 上会带 id / tabIndex / aria-label
    expect(appSrc).toMatch(/<main className="map-wrap"[^>]*>/)
    expect(appSrc).toContain('</main>')
  })
})

// ── 导航可抓取性 ─────────────────────────────────────────────
describe('导航可抓取性', () => {
  it('导航是符合 ARIA tabs 模式的 tablist:可访问名称 + aria-selected + aria-controls,tabpanel 存在', () => {
    // 集成裁决:顶部五模块导航保留 UI 组的 role=tab 按钮(WAI-ARIA tabs 模式的标准做法),
    // 键盘与读屏体验优先于"导航必须是锚点";可抓取性由 hash 直达与面板锚点保证。
    expect(navSrc).toContain('role="tablist"')
    expect(navSrc).toMatch(/aria-label="[^"]+"/)
    // 源码里是 map 模板(1 个),渲染后才是 5 个 tab;渲染层数量由 app-a11y.test.jsx 锁定
    // 菜单数据源可以是 App 内的 MODES,也可以是内容组的 MODULES(菜单是数据)
    expect(navSrc).toMatch(/\{\s*(MODES|MODULES)\.map\(\(m, i\) => \(/)
    expect(modeIds).toHaveLength(5)
    const tabs = [...navSrc.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => m[0])
    expect(tabs).toHaveLength(1)
    for (const t of tabs) {
      expect(t).toContain('role="tab"')
      expect(t).toMatch(/id=\{`gp-tab-\$\{m\.id\}`\}/)
      expect(t).toMatch(/aria-selected=\{mode === m\.id\}/)
      expect(t).toContain('aria-controls="gp-tabpanel"')
      // R2-07：可访问名称来自纯中文 aria-label；emoji 图标是装饰元素（aria-hidden），
      // 不再进入可访问名称，同时可见文本里仍保留模块名
      expect(t).toMatch(/aria-label=\{m\.label\}/)
      // 可见文本里仍必须有模块名（限定在按钮内容结构内，避免只靠 aria-label 通过）
      expect(t).toMatch(/<span[^>]*aria-hidden="true"[^>]*>\{m\.icon\}<\/span>\s*\{m\.label\}\s*<\/button>/)
    }
    // 每个 tab 都要有落点:tabpanel 存在,且由当前选中的 tab 命名
    expect(appSrc).toContain('id="gp-tabpanel"')
    expect(appSrc).toContain('role="tabpanel"')
    expect(appSrc).toContain('aria-labelledby={`gp-tab-${mode}`}')
  })

  it('五个模式 id 与五个面板一一对应', () => {
    expect(modeIds).toEqual(['typhoon', 'quake', 'flight', 'satellite', 'ship'])
    expect(Object.keys(panels)).toEqual(modeIds)
  })

  it('模式跟随地址栏片段(初始读取走 parseHash + hashchange 监听 + 关闭指南保留模块 hash)', () => {
    expect(appSrc).toContain("useState(() => modeFromHash() || 'typhoon')")
    expect(appSrc).toContain("addEventListener('hashchange'")
    // A-14 / A-15 / A-39：不再只锁上述两行字符串，锁住首帧 parseHash 与关闭指南恢复 moduleHref
    const modeStart = appSrc.indexOf('function modeFromHash')
    expect(modeStart).toBeGreaterThan(-1)
    const modeBlock = appSrc.slice(modeStart, modeStart + 350)
    expect(modeBlock).toMatch(/parseHash\(window\.location\.hash\)/)
    expect(modeBlock).toMatch(/if \(route\?\.kind === 'module'\) return route\.to/)
    expect(modeBlock).toMatch(/return legacyModeFromHash\(\)/)
    const closeStart = appSrc.indexOf('const closeGuide = () =>')
    expect(closeStart).toBeGreaterThan(-1)
    const closeBlock = appSrc.slice(closeStart, closeStart + 450)
    expect(closeBlock).toContain('moduleHref(mode)')
    expect(closeBlock).not.toMatch(/replaceState\(null, '', window\.location\.pathname \+ window\.location\.search\)/)
    // 首帧行为由 frontend-remediation-dom.test.jsx 的 <App/> SSR 真实渲染断言
  })
})

// ── 锚点 ─────────────────────────────────────────────────────
describe('锚点', () => {
  it.each(modeIds)('导航片段 #%s 在对应面板上有落点', (mode) => {
    const targets = findAll(panels[mode], (n) => n.attrs.id === mode)
    expect(targets).toHaveLength(1)
    expect(targets[0].tag).toBe('section')
  })

  it.each(Object.entries(panels))('%s 面板没有空链接或 href="#" 假链接', (mode, tree) => {
    for (const a of byTag(tree, 'a')) {
      expect(a.attrs.href, 'href 不能为空').toBeTruthy()
      expect(a.attrs.href).not.toBe('#')
      expect(a.attrs.href).not.toMatch(/^javascript:/i)
    }
  })

  it('外链 target=_blank 时带 rel=noreferrer/noopener', () => {
    const isExternal = (n) => n.tag === 'a' && n.attrs.target === '_blank'
    const external = findAll(panels.quake, isExternal)
      .concat(findAll(panels.flight, isExternal))
      .concat(findAll(panels.satellite, isExternal))
    expect(external.length).toBeGreaterThan(0)
    for (const a of external) expect(a.attrs.rel).toMatch(/noreferrer|noopener/)
  })

  it('航班照片有来源页时是真实外链', () => {
    const links = byTag(panels.flight, 'a')
    expect(links).toHaveLength(1)
    expect(links[0].attrs.href).toBe('https://www.planespotters.net/photo/1')
  })

  it('航班照片没有来源页时不再渲染假链接,图片仍在', () => {
    const tree = render(FlightPanel, {
      ...flightProps,
      flightInfo: { photo: { src: 'https://example.com/cca123.jpg', link: null, photographer: 'Someone' } },
    })
    expect(byTag(tree, 'a')).toHaveLength(0)
    expect(byTag(tree, 'img')).toHaveLength(1)
  })
})

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULE_IDS } from '../src/content/index.js'
import { COPY, BADGE_STATES, badge, errorReason, emergencyLabel, timeAgo } from '../src/copy.js'
import { emergencyOf } from '../src/hooks/useFlights.js'
import { tleStatusCopy } from '../src/utils/interaction.js'
import QuakePanel from '../src/components/QuakePanel.jsx'
import TyphoonPanel from '../src/components/TyphoonPanel.jsx'
import FlightPanel from '../src/components/FlightPanel.jsx'
import ShipPanel from '../src/components/ShipPanel.jsx'

// 卫星面板只用到图层模块里的分组标签和颜色;打桩隔离 deck.gl,渲染测试不依赖图形库能否在 Node 里加载
vi.mock('../src/layers/satelliteLayers.js', () => {
  const keys = ['starlink', 'oneweb', 'stations', 'gps', 'beidou', 'glonass', 'galileo', 'iridium', 'weather', 'others']
  return {
    GROUP_COLORS: Object.fromEntries(keys.map((k) => [k, [128, 128, 128]])),
    GROUP_LABELS: Object.fromEntries(keys.map((k) => [k, k])),
  }
})

// 相对本文件定位,不受 vitest 工作目录影响
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const REASON = '服务暂时不可用（HTTP 502）'
const CJK = '\\u4e00-\\u9fff'
// 台风 / 地震 / 航班 / 卫星是轮询拉取,错误分「加载失败」和「刷新失败」;船舶是长连接,只有「重连中」
const POLLING = MODULE_IDS.filter((m) => m !== 'ship')

// ── 排版规则 ────────────────────────────────────────────────────────────────
// 半角标点不能紧邻中文;省略号统一为单个「…」;中文与英文、数字之间留空格
const HALF_WIDTH = new RegExp(`[,:;!?()](?=[${CJK}])|(?<=[${CJK}])[,:;!?()]`)
const NO_SPACE = new RegExp(`[${CJK}][A-Za-z0-9]|[A-Za-z0-9][${CJK}]`)
const NEXT_STEP = /重试|重连|重新获取|重新连接/
// 「暂无数据」是 R2-01 规定的空态徽标词，不算「无数据」同义词；裸用「无数据」仍然被禁。
const BANNED = /模拟数据|样例数据|示例数据|假数据|正在获取|获取失败|加载出错|出错|(?<!暂)无数据/
// 这些词只允许出现在 src/copy.js;组件和 hooks 里出现即说明状态文案又被内联了
const STATE_WORDS = /加载中|正在加载|正在获取|加载失败|刷新失败|暂无|没有匹配|重试|重连|重新获取|重新连接|演示数据|连接中|连接中断|不可用|未收到数据/

const HAS_CJK = new RegExp(`[${CJK}]`)

// 返回文本违反的中文排版规则;不含中文的文本(纯英文、被扫描器误抓的代码片段)不受约束
function styleIssues(s) {
  if (!HAS_CJK.test(s)) return []
  const issues = []
  if (HALF_WIDTH.test(s)) issues.push('半角标点紧邻中文')
  if (/\.{3}|⋯/.test(s)) issues.push('省略号应为单个「…」')
  if (NO_SPACE.test(s)) issues.push('中文与英文/数字之间应有空格')
  return issues
}

// ── 待检查的文案:静态字符串 + 用样例参数渲染的动态文案 ──────────────────────
function staticStrings(node, out = []) {
  if (typeof node === 'string') out.push(node)
  else if (node && typeof node === 'object') for (const v of Object.values(node)) staticStrings(v, out)
  return out
}

const DYNAMIC = [
  ...POLLING.flatMap((m) => [COPY[m].error.load(REASON), COPY[m].error.stale(REASON)]),
  COPY.typhoon.degraded.demo(REASON),
  COPY.satellite.degraded.stale('3.2 小时', false),
  COPY.satellite.degraded.stale('8.1 天', true),
  COPY.quake.feedNote(4.5),
  COPY.ship.error.reconnecting({ seconds: 3, attempt: 2, noData: false }),
  COPY.ship.error.reconnecting({ seconds: 3, attempt: 2, noData: true }),
  COPY.ship.degraded.demo(REASON),
  COPY.ship.footnote('connecting'),
  COPY.ship.footnote('demo'),
  COPY.ship.footnote('live'),
  COPY.satellite.satcat.failed(REASON, '30 分钟'),
  COPY.satellite.satcat.failed(REASON, null),
]
const ALL_COPY = [...staticStrings(COPY), ...DYNAMIC]

// ── 从源码里提取用户可见文本:字符串字面量、模板字符串静态片段、JSX 文本 ────────
// 启发式扫描:跳过注释和正则字面量(按前一个非空白字符判断 / 是正则还是除号)。
// 返回的 masked 是把注释、正则和字面量内容置空后的同形源码,用来找 JSX 标签之间的文本。
function visibleText(src, withJsx) {
  const literals = []
  const REGEX_START = '(,=:[!&|?{;'
  let masked = ''
  let inTemplate = false
  let buf = ''
  let prev = '' // 前一个非空白的代码字符
  const stack = [] // 模板字符串 ${} 表达式的花括号嵌套深度
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (inTemplate) {
      if (c === '\\') { buf += next ?? ''; i += 2; continue }
      if (c === '`') { literals.push(buf); masked += ' '.repeat(buf.length); inTemplate = false; prev = '`'; i++; continue }
      if (c === '$' && next === '{') {
        literals.push(buf)
        masked += ' '.repeat(buf.length)
        buf = ''
        stack.push(0)
        inTemplate = false
        prev = '{'
        i += 2
        continue
      }
      buf += c
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') { masked += ' '; i++ }
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { masked += src[i] === '\n' ? '\n' : ' '; i++ }
      i += 2
      continue
    }
    if (c === '/' && REGEX_START.includes(prev)) {
      // 正则字面量:跳到不在字符类 [...] 里的下一个 /;遇到换行说明不是正则,按除号处理
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < src.length && src[j] !== '\n') {
        const ch = src[j]
        if (ch === '\\') { j += 2; continue }
        if (ch === '[') inClass = true
        else if (ch === ']') inClass = false
        else if (ch === '/' && !inClass) { closed = true; j++; break }
        j++
      }
      if (closed) {
        while (j < src.length && /[a-z]/.test(src[j])) j++
        masked += ' '.repeat(j - i)
        prev = '/'
        i = j
        continue
      }
    }
    if (c === "'" || c === '"') {
      const quote = c
      let s = ''
      i++
      while (i < src.length && src[i] !== quote && src[i] !== '\n') {
        if (src[i] === '\\') { s += src[i + 1] ?? ''; i += 2 } else { s += src[i]; i++ }
      }
      i++
      literals.push(s)
      masked += quote + ' '.repeat(s.length) + quote
      prev = quote
      continue
    }
    if (c === '`') { inTemplate = true; buf = ''; masked += '`'; i++; continue }
    if (stack.length) {
      const top = stack.length - 1
      if (c === '{') stack[top]++
      else if (c === '}') {
        if (stack[top] === 0) { stack.pop(); inTemplate = true; buf = ''; masked += ' '; i++; continue }
        stack[top]--
      }
    }
    masked += c
    if (!/\s/.test(c)) prev = c
    i++
  }
  if (!withJsx) return literals
  const jsx = []
  // 箭头函数(=>)和比较运算符(>=)的 > 不是标签结尾,它们后面的代码片段不算界面文本
  for (const m of masked.matchAll(/(?<![=>-])>([^<>{}]+)</g)) {
    const t = m[1].trim()
    if (t) jsx.push(t)
  }
  return [...literals, ...jsx]
}

const listDir = (rel) => readdirSync(new URL(rel, import.meta.url)).map((f) => `${rel}${f}`)
const UI_FILES = [
  '../src/App.jsx',
  '../src/main.jsx',
  ...listDir('../src/components/').filter((f) => f.endsWith('.jsx')),
  ...listDir('../src/hooks/').filter((f) => f.endsWith('.js')),
]

// ─────────────────────────────────────────────────────────────────────────────
describe('源码扫描器', () => {
  const SRC = [
    'const re = /[&<>"\']/g // 注释里的 \' 不算',
    'const a = \'加载中…\', b = `更新于 ${x} 前`',
    'const f = (x) => { if (x > 1) { return x < 2 } }',
    'return <div className="x">暂无数据<>{y}</></div>',
  ].join('\n')

  it('只提取字符串、模板静态片段和 JSX 文本,跳过注释和正则', () => {
    expect(visibleText(SRC, true)).toEqual(['加载中…', '更新于 ', ' 前', 'x', '暂无数据'])
  })

  it('箭头函数和比较运算符不会被当成标签', () => {
    const src = 'const pts = all.map((p) => p.coord), ...rest\nconst wide = window.innerWidth <= 860'
    expect(visibleText(src, true)).toEqual([])
  })

  it('中文排版规则只约束含中文的文本', () => {
    expect(styleIssues('加载中...')).toEqual(['省略号应为单个「…」'])
    expect(styleIssues('加载中, 请稍候')).toEqual(['半角标点紧邻中文'])
    expect(styleIssues('加载中,请稍候')).toEqual(['半角标点紧邻中文'])
    expect(styleIssues('30天')).toEqual(['中文与英文/数字之间应有空格'])
    expect(styleIssues('a > b && [...c]')).toEqual([])
    expect(styleIssues('加载中…')).toEqual([])
  })
})

describe('术语', () => {
  it('文案模块与菜单里的五个模块一一对应', () => {
    expect(MODULE_IDS).toEqual(['typhoon', 'quake', 'flight', 'satellite', 'ship'])
    expect(Object.keys(COPY).filter((k) => k !== 'common').sort()).toEqual([...MODULE_IDS].sort())
  })

  it('面板标题固定', () => {
    expect(MODULE_IDS.map((m) => COPY[m].title)).toEqual(['台风追踪', '地震监测', '航班追踪', '卫星追踪', '船舶追踪'])
  })

  it('数据状态徽标用词来自闭集', () => {
    // R2-01：空数据必须显示「暂无数据」，加入闭集。用集合比较锁定闭集本身，
    // 不把数组顺序当成用户可见契约。
    const expected = ['实时', '加载中…', '连接中…', '加载失败', '演示数据', '已停编', '非实时', '已过期', '暂无数据']
    expect(BADGE_STATES).toContain('暂无数据')
    expect([...BADGE_STATES].sort()).toEqual([...expected].sort())
    for (const m of MODULE_IDS) {
      expect(COPY[m].badge.empty, `${m}.badge.empty`).toBe('暂无数据')
      for (const [key, word] of Object.entries(COPY[m].badge)) {
        expect(BADGE_STATES, `${m}.badge.${key}`).toContain(word)
      }
    }
  })

  it('徽标格式为「来源 · 状态」,没有来源时只显示状态', () => {
    expect(badge('USGS', '实时')).toBe('USGS · 实时')
    expect(badge('', '实时')).toBe('实时')
  })

  it('兜底数据统一叫「演示数据」', () => {
    expect(COPY.typhoon.badge.demo).toBe('演示数据')
    expect(COPY.ship.badge.demo).toBe('演示数据')
    for (const s of [COPY.typhoon.degraded.demo(REASON), COPY.ship.degraded.demo(REASON)]) {
      expect(s).toContain('当前显示演示数据')
    }
  })

  it('不使用同义词', () => {
    for (const s of ALL_COPY) expect(s, s).not.toMatch(BANNED)
  })

  it('航班紧急状态代码显示为中文', () => {
    const codes = ['7500', '7600', '7700'].map((squawk) => emergencyOf({ squawk }))
    for (const code of [...codes, 'downed', 'nordo']) {
      expect(COPY.flight.emergency.byCode[code], code).toMatch(new RegExp(`^[${CJK}]+`))
    }
    expect(emergencyLabel('unlawful')).toBe('非法干扰（7500）')
    expect(emergencyLabel('???')).toBe('未知紧急状态')
    expect(emergencyOf({ emergency: 'lifeguard' })).toBeNull()
  })

  it('相对时间用词统一', () => {
    const now = 1_700_000_000_000
    expect(timeAgo(now, now)).toBe('刚刚')
    expect(timeAgo(now - 30_000, now)).toBe('30 秒前')
    expect(timeAgo(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(timeAgo(now - 3 * 3600_000, now)).toBe('3 小时前')
    expect(timeAgo(now - 50 * 3600_000, now)).toBe('2 天前')
  })
})

describe('加载 / 空 / 错误 / 降级四类文案', () => {
  it('每个模块都定义了四类状态', () => {
    for (const m of MODULE_IDS) {
      const c = COPY[m]
      expect(typeof c.loading, m).toBe('string')
      expect(typeof c.empty.list, m).toBe('string')
      const errorKeys = Object.keys(c.error)
      expect(errorKeys.length, m).toBeGreaterThan(0)
      for (const k of errorKeys) expect(typeof c.error[k], `${m}.error.${k}`).toBe('function')
      // 有降级场景的要给出文案,没有的要显式写 null(而不是漏掉)
      const hasDegraded = c.degraded !== null && typeof c.degraded === 'object' && Object.keys(c.degraded).length > 0
      expect(hasDegraded || c.degraded === null, m).toBe(true)
    }
    for (const m of POLLING) expect(Object.keys(COPY[m].error).sort(), m).toEqual(['load', 'stale'])
    expect(Object.keys(COPY.ship.error)).toEqual(['reconnecting'])
    expect(COPY.quake.degraded).toBeNull()
    expect(COPY.flight.degraded).toBeNull()
    for (const m of ['typhoon', 'satellite', 'ship']) expect(COPY[m].degraded).not.toBeNull()
  })

  it('加载文案统一为「正在加载/连接…」，以省略号结尾', () => {
    for (const m of MODULE_IDS) expect(COPY[m].loading, m).toMatch(/^正在(加载|连接).+…$/)
  })

  it('空状态统一为「暂无…数据」与「没有…的…」', () => {
    for (const m of MODULE_IDS) {
      expect(COPY[m].empty.list, m).toMatch(/暂无.+数据$/)
      expect(COPY[m].empty.list, m).not.toMatch(/[。！!]/)
    }
    for (const m of ['quake', 'flight', 'satellite', 'ship']) expect(COPY[m].empty.noMatch, m).toMatch(/^没有/)
    expect(COPY.typhoon.empty.impacts).toMatch(/^预报路径暂不影响/)
  })

  it('错误文案统一句式：{问题}：{原因}，{下一步}。', () => {
    for (const m of POLLING) {
      for (const k of ['load', 'stale']) {
        const s = COPY[m].error[k](REASON)
        expect(s, `${m}.error.${k}`).toMatch(/^[^：，。]+：.+，.+。$/)
        expect(s, `${m}.error.${k}`).toMatch(NEXT_STEP)
      }
      expect(COPY[m].error.load(REASON), m).toContain('加载失败')
      expect(COPY[m].error.stale(REASON), m).toContain('继续显示上一份数据')
    }
    // 船舶是长连接,句式相同但问题描述不带「失败」
    for (const noData of [false, true]) {
      const s = COPY.ship.error.reconnecting({ seconds: 3, attempt: 2, noData })
      expect(s).toMatch(/^[^：，。]+(：[^，。]+)?，.+。$/)
      expect(s).toMatch(NEXT_STEP)
      expect(s.includes('30 秒内未收到数据')).toBe(noData)
    }
  })

  it('降级文案说明当前显示什么、下一步是什么', () => {
    for (const s of [COPY.typhoon.degraded.demo(REASON), COPY.ship.degraded.demo(REASON)]) {
      expect(s).toMatch(/^[^：，。]+：.+，.+。$/)
      expect(s).toMatch(NEXT_STEP)
    }
    for (const expired of [false, true]) {
      const s = COPY.satellite.degraded.stale('8.1 天', expired)
      expect(s).toContain('已有 8.1 天未更新')
      expect(s).toMatch(NEXT_STEP)
      expect(s.includes('低轨卫星位置误差可能很大')).toBe(expired)
    }
  })

  it('错误原因是中文,技术细节只放在括号里', () => {
    const samples = [
      'USGS 502', 'HTTP 500', '403', '429', 'adsb.lol 500 / adsb.fi 502', 'upstream 404',
      'empty-list', 'no-detail', 'tle-unavailable', 'all sources failed', 'bad coords',
      'upstream returned html', 'upstream too small (1234)',
      'Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed',
      'TypeError: fetch failed', 'weird 1234 stuff', '', '1.502',
    ]
    for (const raw of samples) {
      const reason = errorReason(new Error(raw))
      expect(reason.replace(/（[^（）]*）/g, ''), raw).toMatch(new RegExp(`^[${CJK}]+$`))
    }
  })

  it('errorReason 把上游报错映射成统一原因', () => {
    const table = [
      ['USGS 502', '服务暂时不可用（HTTP 502）'],
      ['HTTP 500', '服务暂时不可用（HTTP 500）'],
      ['403', '访问被拒绝（HTTP 403）'],
      ['429', '请求过于频繁（HTTP 429）'],
      ['upstream 404', '数据不存在（HTTP 404）'],
      ['adsb.lol 500 / adsb.fi 502', '多个上游服务暂时不可用（HTTP 500 / 502）'],
      ['empty-list', '暂无台风记录'],
      ['no-detail', '台风详情暂缺'],
      ['tle-unavailable', '本地快照与实时代理均不可用'],
      ['all sources failed', '所有数据源均不可用'],
      ['bad coords', '查询参数无效'],
      ['upstream returned html', '服务返回了异常数据'],
      ['upstream too small (1234)', '服务返回了异常数据'],
      ['1.502', '服务返回了异常数据'],
      ['Failed to fetch', '网络连接失败'],
      ['NetworkError when attempting to fetch resource.', '网络连接失败'],
      ['Load failed', '网络连接失败'],
      ['TypeError: fetch failed', '网络连接失败'],
    ]
    for (const [raw, expected] of table) expect(errorReason(new Error(raw)), raw).toBe(expected)
  })

  it('errorReason 识别超时、取消和空输入', () => {
    const timeout = new Error('signal timed out')
    timeout.name = 'TimeoutError'
    expect(errorReason(timeout)).toBe('请求超时')
    expect(errorReason(new Error('The operation was aborted due to timeout'))).toBe('请求超时')
    const aborted = new Error('The user aborted a request.')
    aborted.name = 'AbortError'
    expect(errorReason(aborted)).toBe('请求已取消')
    for (const v of [undefined, null, '', new Error(''), {}]) expect(errorReason(v)).toBe('服务返回了异常数据')
  })
})

describe('标点与排版', () => {
  it('文案模块里的中文统一全角标点、省略号与空格', () => {
    for (const s of ALL_COPY) expect(styleIssues(s), s).toEqual([])
  })

  it('界面文件里的中文统一全角标点、省略号与空格', () => {
    for (const f of UI_FILES) {
      const bad = visibleText(read(f), f.endsWith('.jsx'))
        .flatMap((s) => styleIssues(s).map((issue) => `${issue}：${s}`))
      expect(bad, f).toEqual([])
    }
  })

  it('状态文案只在 src/copy.js 里,组件和 hooks 不内联', () => {
    for (const f of UI_FILES) {
      for (const s of visibleText(read(f), f.endsWith('.jsx'))) {
        expect(s, `${f}：${s}`).not.toMatch(STATE_WORDS)
        expect(s, `${f}：${s}`).not.toMatch(BANNED)
      }
    }
  })
})

// ── 面板实际渲染:确认四类状态文案真的接到了界面上 ───────────────────────────
const render = (Component, props) => renderToStaticMarkup(h(Component, props))

describe('面板渲染', () => {
  it('地震：加载 / 空 / 筛选为空 / 错误', () => {
    const base = {
      quakes: [], total: 0, selected: null, onSelect() {}, onRetry() {}, error: null, now: Date.now(),
      params: { range: 'day', minMag: 0, colorBy: 'mag', heatmap: false },
    }
    const loading = render(QuakePanel, { ...base, loading: true })
    expect(loading).toContain('正在加载地震数据…')
    expect(loading).toContain('USGS · 加载中…')
    expect(render(QuakePanel, { ...base, loading: false })).toContain('暂无地震数据')
    expect(render(QuakePanel, { ...base, loading: false, total: 12 })).toContain('没有符合筛选条件的地震')
    const failed = render(QuakePanel, { ...base, loading: false, error: 'USGS 502' })
    // R2-02：错误统一由 StateBlock 出口呈现（本地化原因只出现一次，不再有重复 error-tip）
    expect(failed).toContain('请求失败：服务暂时不可用（HTTP 502）')
    expect(failed.split('服务暂时不可用（HTTP 502）').length - 1).toBe(1)
    expect(failed).toContain('role="alert"')
    expect(failed).toMatch(/<button[^>]*>重试<\/button>/)
    expect(failed).toContain('USGS · 加载失败')
    const stale = render(QuakePanel, { ...base, loading: false, error: 'USGS 502', total: 12 })
    expect(stale).toContain('刷新失败：服务暂时不可用（HTTP 502）')
    expect(stale).toContain('不是实时数据')
    expect(stale).toMatch(/<button[^>]*>重试<\/button>/)
    expect(stale).toContain('USGS · 非实时')
  })

  it('台风：加载 / 演示降级 / 刷新失败', () => {
    const typhoon = {
      id: '202601', name: '测试', enname: 'TEST', no: '01', forecasts: {},
      track: [{ time: Date.now(), coord: [125, 20], wind: 30, pressure: 980, power: 11, moveSpeed: 20, moveDir: '西北', cat: 'TY' }],
    }
    const base = {
      typhoons: [typhoon], activeId: typhoon.id, setActiveId() {}, typhoon,
      timeIdx: 0, setTimeIdx() {}, playing: false, setPlaying() {}, speed: 2, setSpeed() {},
      agencies: {}, setAgencies() {}, source: 'live', error: null, onRetry() {}, now: Date.now(),
    }
    expect(render(TyphoonPanel, { ...base, typhoons: [], typhoon: null, source: 'loading' })).toContain('正在加载台风数据…')
    expect(render(TyphoonPanel, { ...base })).toContain('实时')
    const demo = render(TyphoonPanel, { ...base, source: 'sample', error: '502' })
    // R2-02：演示降级只由 StateBlock 呈现一次，不再叠加 notice-tip
    expect(demo).toContain('当前为演示数据（非实时）')
    expect(demo).toContain('服务暂时不可用（HTTP 502）')
    expect(demo.split('服务暂时不可用（HTTP 502）').length - 1).toBe(1)
    expect(demo).toMatch(/自动重连|自动重试/)
    expect(demo).not.toContain('class="notice-tip"')
    expect(demo).toContain('演示数据')
    const stale = render(TyphoonPanel, { ...base, error: 'empty-list' })
    expect(stale).toContain('刷新失败：暂无台风记录')
    expect(stale).toContain('不是实时数据')
    expect(stale).toMatch(/<button[^>]*>重试<\/button>/)
    expect(stale).toContain('非实时')
  })

  it('航班：加载 / 空 / 错误', () => {
    const base = { flights: [], selected: null, onSelect() {}, onRetry() {}, flightInfo: null, loading: false, error: null, updatedAt: null, source: null, now: Date.now() }
    const plane = {
      hex: 'abc123', callsign: 'CA123', reg: 'B-1234', type: 'A320', coord: [116, 40],
      onGround: false, altM: 9000, speedKmh: 800, track: 90, vrateMs: 1, squawk: '1200',
      emergency: null, distKm: 12, time: base.now,
    }
    expect(render(FlightPanel, { ...base, loading: true })).toContain('正在加载航班数据…')
    expect(render(FlightPanel, { ...base })).toContain('正在加载航班数据…') // 从未成功拉取过
    const live = render(FlightPanel, { ...base, flights: [plane], updatedAt: base.now, source: 'adsb.lol' })
    expect(live).toContain('adsb.lol · 实时')
    // R2-01：空数据不再显示「实时」，改为「暂无数据」
    const empty = render(FlightPanel, { ...base, updatedAt: base.now, source: 'adsb.lol' })
    expect(empty).toContain('当前区域暂无航班数据')
    expect(empty).toContain('adsb.lol · 暂无数据')
    expect(empty).not.toContain('adsb.lol · 实时')
    const failed = render(FlightPanel, { ...base, error: 'HTTP 502' })
    // R2-02：错误统一由 StateBlock 呈现（本地化原因只出现一次）
    expect(failed).toContain('请求失败：服务暂时不可用（HTTP 502）')
    expect(failed.split('服务暂时不可用（HTTP 502）').length - 1).toBe(1)
    expect(failed).toContain('role="alert"')
    expect(failed).toMatch(/<button[^>]*>重试<\/button>/)
    expect(failed).toContain('ADS-B · 加载失败')
  })

  it('船舶：连接中 / 演示降级 / 重连中', () => {
    const vessel = {
      id: '1', mmsi: 353136000, name: 'EVER GIVEN', type: 'container', country: '巴拿马',
      speedKnots: 12, bearing: 90, dest: '新加坡', coord: [103, 1],
    }
    const base = {
      ships: [], selected: null, onSelect() {}, onRetry() {}, mode: 'connecting', error: null,
      source: COPY.ship.sourceNote.connecting,
      colorBy: 'type', setColorBy() {}, visibleTypes: {}, setVisibleTypes() {},
      visibleCountries: new Set(), setVisibleCountries() {},
      simSpeed: 60, setSimSpeed() {}, resetSim() {}, simTimeRef: { current: null },
    }
    const connecting = render(ShipPanel, { ...base })
    expect(connecting).toContain('正在连接 AIS 实时流…')
    expect(connecting).toContain('aisstream · 连接中…')
    // 来源只在徽标出现；footer 不再重复连接来源说明，也不出现演示数据措辞
    expect(connecting).toContain(COPY.ship.footnote('connecting'))
    expect(connecting).not.toContain(COPY.ship.sourceNote.connecting)
    expect(connecting).not.toContain('aisstream.io')
    expect(connecting).not.toContain('演示数据')
    expect(connecting).not.toContain(COPY.ship.sourceNote.demo)
    const demoSentence = COPY.ship.degraded.demo(COPY.ship.degraded.reasons.retries)
    const demo = render(ShipPanel, {
      ...base, mode: 'demo', ships: [vessel], error: demoSentence, source: COPY.ship.sourceNote.demo,
    })
    // R2-02：演示降级只由 StateBlock 呈现一次；演示模式仍叫「演示数据」
    expect(demo).toContain('当前为演示数据（非实时）')
    expect(demo).toContain(demoSentence)
    expect(demo.split(demoSentence).length - 1).toBe(1)
    expect(demo).not.toContain('class="notice-tip"')
    expect(demo).toContain('演示数据')
    expect(demo).toContain(COPY.ship.footnote('demo'))
    expect(demo).not.toContain('aisstream.io')
    const demoFoot = demo.match(/<footer[^>]*>([\s\S]*?)<\/footer>/)?.[1] || ''
    expect(demoFoot).not.toContain('实时流')
    expect(demoFoot).not.toContain('aisstream')
    const retrySentence = COPY.ship.error.reconnecting({ seconds: 3, attempt: 2, noData: true })
    const retry = render(ShipPanel, { ...base, error: retrySentence })
    // R2-02：错误由 StateBlock 统一出口呈现，面板不再额外渲染重复的 error-tip。
    // 断言语义而不是样式：同一句错误只出现一次，且不是「标题：标题」式重复包裹。
    expect(retry).toContain(retrySentence)
    expect(retry.split(retrySentence).length - 1).toBe(1)
    expect(retry).not.toMatch(/AIS 实时流连接中断：AIS 实时流连接中断/)
    expect(retry).toContain('role="alert"')
    expect(retry).toMatch(/<button[^>]*>重试<\/button>/)
  })

  it('卫星：加载 / 空 / 星历过期 / 错误', async () => {
    // 卫星面板依赖 deck.gl 图层模块,单独动态导入,避免影响其他面板的测试
    const { default: SatellitePanel } = await import('../src/components/SatellitePanel.jsx')
    const iss = { id: '25544', norad: '25544', name: 'ISS', group: 'stations', lon: 100, lat: 20, alt: 420000 }
    const base = {
      satellites: [], satinfo: null, selected: null, onSelect() {},
      visibleGroups: {}, setVisibleGroups() {}, speed: 1, setTimeSpeed() {}, resetTime() {},
      simTimeRef: { current: null }, showFootprint: true, setShowFootprint() {},
      loading: false, progress: 0, error: null, updatedAt: null, tleAge: null, tleWarn: false, tleExpired: false,
    }
    expect(render(SatellitePanel, { ...base, loading: true })).toContain('正在加载卫星数据…')
    expect(render(SatellitePanel, { ...base })).toContain('正在加载卫星数据…') // 从未成功拉取过
    const live = render(SatellitePanel, { ...base, satellites: [iss], updatedAt: Date.now() })
    expect(live).toContain('CelesTrak · 实时')
    // R2-01：App 传入 status.code=empty 时徽标是「暂无数据」（无数据不说实时）
    const emptyStatus = tleStatusCopy({ count: 0, now: Date.now() })
    const empty = render(SatellitePanel, { ...base, updatedAt: Date.now(), status: emptyStatus })
    expect(empty).toContain('暂无卫星数据')
    expect(empty).toContain('CelesTrak · 暂无数据')
    expect(empty).not.toContain('CelesTrak · 实时')
    // 过期星历必须带真实记录：没有记录时状态是「暂无数据」而不是「已过期」
    const expired = render(SatellitePanel, { ...base, satellites: [iss], updatedAt: Date.now(), tleAge: 8.1 * 86400e3, tleWarn: true, tleExpired: true })
    expect(expired).toContain('卫星星历（TLE）已有 8.1 天未更新，低轨卫星位置误差可能很大。可点击右上角 ⟳ 重新获取。')
    expect(expired).toContain('CelesTrak · 已过期')
    const failed = render(SatellitePanel, { ...base, error: 'tle-unavailable' })
    expect(failed).toContain('卫星星历（TLE）加载失败：本地快照与实时代理均不可用，可点击右上角 ⟳ 重试。')
    expect(failed).toContain('CelesTrak · 加载失败')
  })
})

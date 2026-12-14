// App 侧的地图工作流守卫：面板开合、fitBounds padding、减少动态效果。
// 这些行为落在 effect / 回调里，SSR 渲染测不到，这里用源码守卫锁定接线，
// 真正的数值逻辑由 tests/interaction.test.js 的纯函数测试覆盖。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')

describe('面板开合与地图可视区域', () => {
  it('fitBounds 的 padding 来自实测，不再写死 70 / 50% 视口', () => {
    expect(src).not.toMatch(/innerHeight \* 0\.5/)
    expect(src).not.toMatch(/top:\s*70\b/)
    expect(src).toMatch(/computeViewportInsets/)
  })

  it('实测顶栏与面板尺寸，并在变化时重新测量', () => {
    expect(src).toMatch(/getBoundingClientRect/)
    expect(src).toMatch(/ResizeObserver/)
    expect(src).toMatch(/measureInsets/)
  })

  it('面板开合后 resize 地图并把右下控件抬到实测面板之上', () => {
    expect(src).toMatch(/applyControlOffset/)
    expect(src).toMatch(/\.resize\(\)/)
    expect(src).toMatch(/maplibregl-ctrl-bottom-right/)
    // 面板开合必须触发一次同步
    expect(src).toMatch(/\[\s*panelOpen[^\]]*syncMapViewport/)
  })
})

describe('减少动态效果', () => {
  it('所有镜头动画时长都经过 flyDuration / dur()', () => {
    const durations = [...src.matchAll(/duration:\s*([^\n,}]+)/g)].map((m) => m[1].trim())
    expect(durations.length).toBeGreaterThan(3)
    for (const d of durations) expect(d, `未走 flyDuration：${d}`).toMatch(/^(dur|flyDuration)\(/)
  })

  it('脉冲动画循环受 shouldAnimatePulse 约束', () => {
    expect(src).toMatch(/shouldAnimatePulse\(reduceMotion/)
  })

  it('面板开合与选中高亮不使用 JS 动画', () => {
    expect(src).not.toMatch(/\.animate\(/)
    expect(src).not.toMatch(/scrollIntoView\(\{[^}]*smooth/)
  })
})

describe('卫星状态契约', () => {
  it('App 消费架构专家新增的 TLE 字段', () => {
    for (const field of ['tleStatus', 'tleSource', 'tleDegradedReasons', 'tleSourceNotes', 'tleMeta', 'tleDropped', 'tleRefreshError']) {
      expect(src, `App 未消费 ${field}`).toContain(field)
    }
    expect(src).toMatch(/tleStatusCopy/)
  })
})

describe('卫星数据换新与后台刷新', () => {
  it('选中项在数据换新后对账，消失时明确取消并播报', () => {
    expect(src).toMatch(/reconcileSelection\(/)
    expect(src).toContain('不再包含')
  })

  it('播报口径统一走 announceFor', () => {
    expect(src).toMatch(/announceFor\(status/)
  })

  it('后台刷新/升级不触发镜头动画或强制滚动', () => {
    expect(src).not.toMatch(/scrollIntoView/)
    const start = src.indexOf('// 数据换新')
    const end = src.indexOf('}, [sat.satellites', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = src.slice(start, end)
    expect(block).toMatch(/reconcileSelection\(/)
    // 对账 effect 只改状态与播报，不得带动镜头、滚动或焦点
    expect(block).not.toMatch(/flyTo|fitBounds|scrollIntoView|\.focus\(/)
  })

  it('模式镜头 effect 只依赖 mode（A-04），台风/卫星数据到达不会带动镜头', () => {
    const m = src.match(/useEffect\(\(\) => \{\s*flyToMode\(mode\)\s*\}, \[([^\]]*)\]\)/)
    expect(m).toBeTruthy()
    // 旧测试只断言不含 sat.*；现收紧为依赖数组必须恰好是 mode
    expect(m[1].trim()).toBe('mode')
    expect(src).not.toMatch(/flyToMode\([^)]*\)\s*\}, \[[^\]]*typhoon/)
  })

  it('台风数据到达用 previous-id ref 守卫且仅在台风模块内 fitBounds（A-04）', () => {
    const start = src.indexOf('const prevTyphoonIdRef')
    expect(start).toBeGreaterThan(-1)
    const block = src.slice(start, start + 700)
    expect(block).toContain('prevTyphoonIdRef')
    expect(block).toMatch(/if \(mode !== 'typhoon' \|\| !typhoon \|\| id === prev\) return/)
    expect(block).toMatch(/fitTyphoonBounds\(typhoon\)/)
    expect(block).toMatch(/\}, \[mode, typhoon\?\.id, fitTyphoonBounds\]\)/)
  })

  it('关闭指南恢复模块 hash；skip link 聚焦主内容且不改写 hash（A-14 / A-15）', () => {
    const closeStart = src.indexOf('const closeGuide = () =>')
    expect(closeStart).toBeGreaterThan(-1)
    const closeBlock = src.slice(closeStart, closeStart + 450)
    expect(closeBlock).toContain('moduleHref(mode)')
    expect(closeBlock).toMatch(/replaceState\(null, '', `\$\{window\.location\.pathname\}\$\{window\.location\.search\}\$\{href\}`\)/)
    expect(closeBlock).not.toMatch(/replaceState\(null, '', window\.location\.pathname \+ window\.location\.search\)/)
    const skipStart = src.indexOf('const onSkipToMain = useCallback')
    expect(skipStart).toBeGreaterThan(-1)
    const skipBlock = src.slice(skipStart, skipStart + 260)
    expect(skipBlock).toMatch(/e\.preventDefault\?\.\(\)/)
    expect(skipBlock).toMatch(/document\.getElementById\('gp-main'\)\?\.focus\?\.\(\)/)
    expect(skipBlock).not.toMatch(/location\.hash|setMode/)
    expect(src).toContain("useState(() => modeFromHash() || 'typhoon')")
    expect(src).toMatch(/parseHash\(window\.location\.hash\)/)
  })

  it('署名条实测高度驱动图例避让；轮询按模式与可见性启用（A-26 / A-36）', () => {
    expect(src).toContain("--gp-attrib-h")
    expect(src).toMatch(/querySelector\?\.\('\.maplibregl-ctrl-attrib'\)/)
    expect(src).toMatch(/observeEl\(root\.querySelector\('\.maplibregl-ctrl-bottom-right'\)\)/)
    expect(src).toMatch(/useEarthquakes\(quakeParams\.range, mode === 'quake'\)/)
    expect(src).toMatch(/useTyphoons\(mode === 'typhoon'\)/)
  })
})

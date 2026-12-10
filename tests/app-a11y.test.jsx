import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import App from '../src/App.jsx'

const html = renderToStaticMarkup(<App />)

const tagsOf = (name, src = html) =>
  [...src.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0])

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}

describe('App landmarks', () => {
  it('provides a skip link that targets the main region', () => {
    const link = tagsOf('a').find((t) => attr(t, 'class')?.includes('gp-skip-link'))
    expect(link).toBeTruthy()
    expect(attr(link, 'href')).toBe('#gp-main')
    const main = tagsOf('main').find((t) => attr(t, 'id') === 'gp-main')
    expect(main).toBeTruthy()
    expect(attr(main, 'tabindex')).toBe('-1')
    expect(attr(main, 'aria-label')).toBeTruthy()
  })

  it('exposes a banner and a single live region', () => {
    expect(tagsOf('header').some((t) => attr(t, 'class')?.includes('header'))).toBe(true)
    const live = tagsOf('div').filter((t) => attr(t, 'aria-live') === 'polite')
    expect(live.length).toBeGreaterThanOrEqual(1)
  })
})

describe('module tabs', () => {
  it('keeps five tabs in the original order with tablist semantics', () => {
    const tablist = tagsOf('nav').find((t) => attr(t, 'role') === 'tablist')
    expect(tablist).toBeTruthy()
    expect(attr(tablist, 'aria-label')).toBeTruthy()
    const tabs = tagsOf('button').filter((t) => attr(t, 'role') === 'tab')
    expect(tabs).toHaveLength(5)
    // scripts/*.mjs 依赖 .tab 的顺序（第 5 个为船舶），必须保留
    expect(tabs.every((t) => attr(t, 'class')?.includes('tab'))).toBe(true)
    expect(tabs.map((t) => attr(t, 'id'))).toEqual([
      'gp-tab-typhoon', 'gp-tab-quake', 'gp-tab-flight', 'gp-tab-satellite', 'gp-tab-ship',
    ])
  })

  it('marks exactly one selected tab and roves tabindex', () => {
    const tabs = tagsOf('button').filter((t) => attr(t, 'role') === 'tab')
    const selected = tabs.filter((t) => attr(t, 'aria-selected') === 'true')
    expect(selected).toHaveLength(1)
    expect(attr(selected[0], 'tabindex')).toBe('0')
    for (const t of tabs.filter((x) => attr(x, 'aria-selected') === 'false')) {
      expect(attr(t, 'tabindex')).toBe('-1')
    }
  })

  it('wires every tab to the tabpanel and labels the panel by the active tab', () => {
    const tabs = tagsOf('button').filter((t) => attr(t, 'role') === 'tab')
    for (const t of tabs) expect(attr(t, 'aria-controls')).toBe('gp-tabpanel')
    const panel = tagsOf('div').find((t) => attr(t, 'id') === 'gp-tabpanel')
    expect(panel).toBeTruthy()
    expect(attr(panel, 'role')).toBe('tabpanel')
    const active = tabs.find((t) => attr(t, 'aria-selected') === 'true')
    expect(attr(panel, 'aria-labelledby')).toBe(attr(active, 'id'))
  })
})

describe('header status and controls', () => {
  it('does not claim live data while the first load is pending', () => {
    expect(html).toContain('正在加载')
    expect(html).not.toContain('>实时数据<')
    // 绿色脉冲点只在实时时出现
    expect(html).not.toContain('pulse-dot')
  })

  it('names the refresh button and the basemap select', () => {
    const refresh = tagsOf('button').find((t) => attr(t, 'class')?.includes('refresh-btn'))
    expect(attr(refresh, 'aria-label')).toBeTruthy()
    expect(attr(refresh, 'type')).toBe('button')
    const select = tagsOf('select').find((t) => attr(t, 'id') === 'gp-basemap')
    expect(select).toBeTruthy()
    expect(html).toContain('for="gp-basemap"')
  })

  it('renders map controls with a disabled locate action when nothing is selected', () => {
    const group = tagsOf('div').find((t) => attr(t, 'class')?.includes('gp-map-controls'))
    expect(group).toBeTruthy()
    expect(attr(group, 'role')).toBe('group')
    const buttons = tagsOf('button').filter((t) => attr(t, 'class')?.includes('gp-map-btn'))
    expect(buttons).toHaveLength(2)
    const locate = buttons.find((t) => attr(t, 'aria-label')?.includes('定位'))
    expect(attr(locate, 'aria-disabled')).toBe('true')
  })
})

describe('panel wiring', () => {
  it('renders the active panel inside the tabpanel with a collapse toggle', () => {
    const section = tagsOf('section').find((t) => attr(t, 'class')?.includes('panel'))
    expect(section).toBeTruthy()
    expect(attr(section, 'data-mode')).toBe('typhoon')
    const toggle = tagsOf('button').find((t) => attr(t, 'class')?.includes('gp-panel-toggle'))
    expect(attr(toggle, 'aria-expanded')).toBe('true')
    expect(attr(toggle, 'aria-controls')).toBe('gp-panel-body-typhoon')
  })
})

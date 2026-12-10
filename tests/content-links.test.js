import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  MODULE_IDS, GUIDES, DATA_SOURCES,
  moduleById, guideById, sourceById, guideForModule,
  guideHref, moduleHref, linkHref, linkName, linkProps, parseHash, allLinks,
} from '../src/content/index.js'
import HelpPanel from '../src/content/HelpPanel.jsx'

const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8').toLowerCase()
const CJK = /\p{Script=Han}/u
const ID = /^[a-z][a-z0-9-]*$/
const LINKS = allLinks()

// 链接 → 目标对象 / 目标名称(模块标签、指南标题、数据源名称)
const targetOf = (link) => (
  link.kind === 'module' ? moduleById(link.to)
    : link.kind === 'guide' ? guideById(link.to)
      : link.kind === 'source' ? sourceById(link.to)
        : null
)
const targetName = (link) => {
  const target = targetOf(link)
  if (!target) return ''
  return link.kind === 'module' ? target.label : link.kind === 'guide' ? target.title : target.name
}
const where = (link) => `${link.from} → ${link.kind}:${link.to}`

describe('指南结构', () => {
  it('指南 id 唯一、格式规范,总览排在第一篇', () => {
    const ids = GUIDES.map((g) => g.id)
    expect(ids.every((id) => ID.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    expect(GUIDES[0].id).toBe('overview')
  })

  it('每篇指南都有中文标题、摘要和正文', () => {
    for (const g of GUIDES) {
      expect(CJK.test(g.title), `${g.id} 标题`).toBe(true)
      expect(CJK.test(g.summary), `${g.id} 摘要`).toBe(true)
      expect(g.sections.length, `${g.id} 章节数`).toBeGreaterThan(0)
      for (const s of g.sections) {
        expect(CJK.test(s.heading), `${g.id} 章节标题`).toBe(true)
        expect(s.items.length, `${g.id}「${s.heading}」条目数`).toBeGreaterThan(0)
        for (const item of s.items) expect(item.trim().length > 0, `${g.id} 有空条目`).toBe(true)
      }
    }
  })

  it('每个模块都有且只有一篇指南,指南只指向真实模块', () => {
    for (const id of MODULE_IDS) {
      const guides = GUIDES.filter((g) => g.module === id)
      expect(guides.map((g) => g.id), `模块 ${id} 的指南`).toHaveLength(1)
      expect(guideForModule(id).id).toBe(guides[0].id)
    }
    for (const g of GUIDES) {
      if (g.module !== null) expect(MODULE_IDS, `${g.id}.module`).toContain(g.module)
    }
  })

  it('数据源 id 唯一,登记的模块都是真实模块', () => {
    const ids = DATA_SOURCES.map((s) => s.id)
    expect(ids.every((id) => ID.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    for (const s of DATA_SOURCES) {
      expect(s.modules.length, `${s.id} 未登记模块`).toBeGreaterThan(0)
      for (const m of s.modules) expect(MODULE_IDS, `${s.id}.modules`).toContain(m)
    }
  })

  it('配置数据是只读的', () => {
    expect(Object.isFrozen(GUIDES)).toBe(true)
    expect(Object.isFrozen(GUIDES[0].links)).toBe(true)
    expect(Object.isFrozen(DATA_SOURCES)).toBe(true)
    expect(() => { GUIDES.push({}) }).toThrow()
  })
})

describe('真实互链', () => {
  it('每条链接都能解析到真实目标', () => {
    expect(LINKS.length).toBeGreaterThan(0)
    for (const link of LINKS) {
      expect(targetOf(link), where(link)).not.toBeNull()
      expect(linkHref(link), where(link)).toBeTruthy()
    }
  })

  it('链接没有自环和重复', () => {
    for (const g of GUIDES) {
      const keys = g.links.map((l) => `${l.kind}:${l.to}`)
      expect(new Set(keys).size, `${g.id} 有重复链接`).toBe(keys.length)
      expect(keys, `${g.id} 链接到自己`).not.toContain(`guide:${g.id}`)
    }
  })

  it('每篇模块指南都能打开自己的模块', () => {
    for (const g of GUIDES.filter((x) => x.module)) {
      expect(g.links.some((l) => l.kind === 'module' && l.to === g.module), `${g.id} 缺少打开模块的链接`).toBe(true)
    }
  })

  it('总览链接到全部模块', () => {
    const targets = guideById('overview').links.filter((l) => l.kind === 'module').map((l) => l.to)
    expect([...targets].sort()).toEqual([...MODULE_IDS].sort())
  })

  it('指南之间的链接是双向的', () => {
    const linksTo = (from, to) => guideById(from).links.some((l) => l.kind === 'guide' && l.to === to)
    for (const link of LINKS.filter((l) => l.kind === 'guide')) {
      expect(linksTo(link.to, link.from), `${link.from} → ${link.to} 没有回链`).toBe(true)
    }
  })

  it('从总览出发可以到达每一篇指南', () => {
    const seen = new Set(['overview'])
    const queue = ['overview']
    while (queue.length) {
      const id = queue.shift()
      for (const l of guideById(id).links) {
        if (l.kind === 'guide' && !seen.has(l.to)) { seen.add(l.to); queue.push(l.to) }
      }
    }
    expect([...seen].sort()).toEqual(GUIDES.map((g) => g.id).sort())
  })

  it('每个模块指南都链接到该模块用到的全部数据源,没有多余的', () => {
    for (const g of GUIDES.filter((x) => x.module)) {
      const expected = DATA_SOURCES.filter((s) => s.modules.includes(g.module)).map((s) => s.id).sort()
      const actual = g.links.filter((l) => l.kind === 'source').map((l) => l.to).sort()
      expect(actual, `${g.id} 的数据源链接`).toEqual(expected)
    }
  })

  it('数据来源指南链接到全部数据源', () => {
    const targets = guideById('data-sources').links.filter((l) => l.kind === 'source').map((l) => l.to)
    expect([...targets].sort()).toEqual(DATA_SOURCES.map((s) => s.id).sort())
  })

  it('外部数据源是 README 已记载的真实站点', () => {
    for (const s of DATA_SOURCES) {
      const url = new URL(s.url)
      expect(url.protocol, s.id).toBe('https:')
      expect(README.includes(url.hostname.toLowerCase()), `${s.id} 的域名 ${url.hostname} 不在 README 中`).toBe(true)
    }
  })
})

describe('可访问中文名称', () => {
  it('每条链接都有中文名称', () => {
    for (const link of LINKS) {
      expect(typeof link.label).toBe('string')
      expect(link.label, where(link)).toBe(link.label.trim())
      expect(CJK.test(link.label), `${where(link)} 的名称不含中文`).toBe(true)
    }
  })

  it('链接名称不是“点击这里”之类的泛称', () => {
    const GENERIC = ['点击这里', '点此', '这里', '详情', '更多', '查看', '点击', '链接', 'click here', 'read more', 'learn more', 'here', 'more', 'link']
    for (const link of LINKS) expect(GENERIC, where(link)).not.toContain(link.label.toLowerCase())
  })

  it('链接名称包含目标名称', () => {
    for (const link of LINKS) {
      const name = targetName(link)
      expect(name, where(link)).not.toBe('')
      expect(link.label.includes(name), `${where(link)} 的名称未包含“${name}”`).toBe(true)
    }
  })

  it('相同名称的链接指向同一目标', () => {
    const hrefByName = new Map()
    for (const link of LINKS) {
      const name = linkName(link)
      const href = linkHref(link)
      if (!hrefByName.has(name)) hrefByName.set(name, href)
      expect(hrefByName.get(name), `名称“${name}”指向了多个目标`).toBe(href)
    }
  })

  it('指南标题与数据源名称都是中文且互不相同', () => {
    const names = [...GUIDES.map((g) => g.title), ...DATA_SOURCES.map((s) => s.name)]
    expect(names.every((n) => CJK.test(n))).toBe(true)
    expect(new Set(names).size).toBe(names.length)
  })

  it('外链在新窗口打开,并带 noopener/noreferrer 和中文提示', () => {
    for (const link of LINKS.filter((l) => l.kind === 'source')) {
      const props = linkProps(link)
      expect(props.target, where(link)).toBe('_blank')
      expect(props.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']))
      expect(props['aria-label']).toBe(`${link.label}（新窗口打开）`)
      expect(linkName(link)).toBe(props['aria-label'])
    }
    for (const link of LINKS.filter((l) => l.kind !== 'source')) {
      expect(linkProps(link), where(link)).toEqual({ href: linkHref(link) })
    }
  })
})

describe('链接解析', () => {
  it('站内链接可以还原成目标', () => {
    for (const g of GUIDES) expect(parseHash(guideHref(g.id))).toEqual({ kind: 'guide', to: g.id })
    for (const id of MODULE_IDS) expect(parseHash(moduleHref(id))).toEqual({ kind: 'module', to: id })
  })

  it('同名的指南和模块靠路径区分', () => {
    const shared = MODULE_IDS.find((id) => guideById(id))
    expect(shared).toBeTruthy()
    expect(parseHash(`#/guide/${shared}`)).toEqual({ kind: 'guide', to: shared })
    expect(parseHash(`#/module/${shared}`)).toEqual({ kind: 'module', to: shared })
  })

  it('未知目标、空 hash 和非法路径都不会解析成链接', () => {
    const bad = ['', '#', '#/guide/', '#/guide/nope', '#/module/nope', '#/guide/typhoon/extra', '#/source/usgs', 'https://example.com/#/guide/typhoon', undefined, null]
    for (const hash of bad) expect(parseHash(hash), String(hash)).toBeNull()
    expect(linkHref({ kind: 'guide', to: 'nope' })).toBeNull()
    expect(linkHref({ kind: 'module', to: 'nope' })).toBeNull()
    expect(linkHref({ kind: 'source', to: 'nope' })).toBeNull()
    expect(linkHref({ kind: 'unknown', to: 'typhoon' })).toBeNull()
    expect(linkHref(null)).toBeNull()
    expect(linkProps({ kind: 'module', to: 'nope' })).toBeNull()
  })
})

describe('渲染后的可访问名称', () => {
  const decode = (s) => s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&')

  const render = (guideId) => renderToStaticMarkup(createElement(HelpPanel, { guideId, onClose: () => {} }))

  // 静态渲染结果里的每个 <a>:href、可访问名称(aria-label 优先,否则可见文字)、新窗口属性
  const anchorsOf = (html) => [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => {
    const attr = (name) => (new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs) || [])[1]
    const text = decode(inner.replace(/<[^>]*>/g, ''))
    return {
      href: attr('href'),
      name: attr('aria-label') ?? text,
      target: attr('target'),
      rel: attr('rel'),
      current: attr('aria-current'),
    }
  })

  const titleOf = (html) => (/<h2[^>]*id="help-title"[^>]*>([\s\S]*?)<\/h2>/.exec(html) || [])[1]
  const pair = (href, name) => `${href} :: ${name}`

  it('每篇指南渲染出的链接都带 href 和中文可访问名称', () => {
    for (const g of GUIDES) {
      const anchors = anchorsOf(render(g.id))
      expect(anchors.length, `${g.id} 链接数`).toBe(g.links.length + GUIDES.length)
      for (const a of anchors) {
        expect(a.href, `${g.id} 缺 href`).toBeTruthy()
        expect(a.href).not.toBe('#')
        expect(CJK.test(a.name), `${g.id} 的链接“${a.name}”不含中文`).toBe(true)
      }
    }
  })

  it('渲染出的链接与内容里的链接一一对应', () => {
    for (const g of GUIDES) {
      const expected = [
        ...g.links.map((l) => pair(linkHref(l), linkName(l))),
        ...GUIDES.map((x) => pair(guideHref(x.id), x.title)),
      ].sort()
      const actual = anchorsOf(render(g.id)).map((a) => pair(a.href, a.name)).sort()
      expect(actual, g.id).toEqual(expected)
    }
  })

  it('外链渲染为新窗口,并带安全属性和中文提示', () => {
    for (const g of GUIDES) {
      const external = anchorsOf(render(g.id)).filter((a) => a.target === '_blank')
      expect(external.length, `${g.id} 外链数`).toBe(g.links.filter((l) => l.kind === 'source').length)
      for (const a of external) {
        expect(a.href.startsWith('https://')).toBe(true)
        expect(a.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']))
        expect(a.name.endsWith('（新窗口打开）')).toBe(true)
      }
    }
  })

  it('面板本身有可访问的名称、关闭按钮和目录地标', () => {
    const html = render('typhoon')
    expect(html).toContain('id="help-panel"')
    expect(html).toContain('aria-labelledby="help-title"')
    expect(titleOf(html)).toBe(guideById('typhoon').title)
    expect(html).toContain('aria-label="关闭使用指南"')
    expect(html).toContain('aria-label="指南目录"')
    expect(html).toContain('<nav')
  })

  it('当前指南在目录里标记为当前页,未知指南回退到总览', () => {
    const current = anchorsOf(render('ship')).filter((a) => a.current === 'page')
    expect(current).toHaveLength(1)
    expect(current[0].href).toBe(guideHref('ship'))
    expect(titleOf(render('nope'))).toBe(guideById('overview').title)
  })
})

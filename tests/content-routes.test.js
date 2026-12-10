import { describe, it, expect } from 'vitest'
import {
  GUIDES, MODULES, guideForModule, guideHref, moduleHref, parseHash as parseHashFull,
} from '../src/content/index.js'
import {
  GUIDE_IDS, GUIDE_ID_BY_MODULE, guideIdForModule,
  guideHref as routeGuideHref, moduleHref as routeModuleHref, parseHash,
} from '../src/content/routes.js'

// 首屏只带路由知识(routes.js),指南正文与数据源登记表懒加载。
// 这里锁住 routes.js 与内容配置的一致性,避免两份 id 清单悄悄漂移。
describe('首屏路由知识与内容配置一致', () => {
  it('指南 id 白名单与 GUIDES 完全一致', () => {
    expect([...GUIDE_IDS].sort()).toEqual(GUIDES.map((g) => g.id).sort())
  })

  it('模块→指南映射与 guideForModule 一致', () => {
    for (const m of MODULES) {
      const full = guideForModule(m.id)
      expect(guideIdForModule(m.id)).toBe(full ? full.id : 'overview')
    }
    expect(Object.keys(GUIDE_ID_BY_MODULE).sort()).toEqual(MODULES.map((m) => m.id).sort())
  })

  it('href 构造与内容组一致', () => {
    for (const m of MODULES) expect(routeModuleHref(m.id)).toBe(moduleHref(m.id))
    for (const g of GUIDES) expect(routeGuideHref(g.id)).toBe(guideHref(g.id))
  })

  it('parseHash 与内容组逐例一致(含非法输入)', () => {
    const cases = [
      '', '#', '#/guide/', '#/guide/nope', '#/module/nope', '#/guide/typhoon/extra',
      '#/source/usgs', 'https://example.com/#/guide/typhoon', undefined, null,
      '#/module/ship', '#/module/typhoon', '#/guide/faq', '#/guide/data-sources',
      '#/guide/overview', '#/guide/satellite',
    ]
    for (const c of cases) expect(parseHash(c)).toEqual(parseHashFull(c))
  })
})

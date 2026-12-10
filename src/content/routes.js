// 首屏只需要"路由知识":模块 id、模块→指南 id、指南 id 白名单与 hash 解析。
//
// 指南正文(guides.js,约 6 kB gzip)、数据源登记表(sources.js,约 4 kB gzip)与
// HelpPanel 都只在用户点「数据来源 / 使用指南」之后才需要,由 App.jsx 懒加载;
// 放进首屏会白付解析与执行成本(首屏体积门禁 tests/first-screen-budget.test.js 会拦)。
//
// 这里的 id 清单与 guides.js / modules.js 的一致性由 tests/content-routes.test.js 锁定,
// 改动指南或模块时两边必须同步。
import { MODULE_IDS } from './modules.js'

// 指南 id 白名单(与 GUIDES 的 id 顺序无关,只用于校验 hash)
export const GUIDE_IDS = Object.freeze([
  'overview', 'typhoon', 'quake', 'flight', 'satellite', 'ship', 'data-sources', 'faq',
])

// 模块 → 该模块的使用指南 id(等价于 links.js 的 guideForModule(moduleId)?.id)
export const GUIDE_ID_BY_MODULE = Object.freeze({
  typhoon: 'typhoon',
  quake: 'quake',
  flight: 'flight',
  satellite: 'satellite',
  ship: 'ship',
})

export const moduleHref = (id) => `#/module/${id}`
export const guideHref = (id) => `#/guide/${id}`

// 「使用指南」按钮用:当前模块没有专属指南时回到总览
export const guideIdForModule = (moduleId) => GUIDE_ID_BY_MODULE[moduleId] || 'overview'

// location.hash → { kind, to };空 hash、非法路径、未知目标都返回 null
// 与 links.js 的 parseHash 行为一致(测试逐例比对),只是不牵连指南正文
export function parseHash(hash) {
  const m = /^#\/(module|guide)\/([a-z0-9-]+)$/.exec(String(hash || ''))
  if (!m) return null
  const [, kind, to] = m
  const known = kind === 'module' ? MODULE_IDS.includes(to) : GUIDE_IDS.includes(to)
  return known ? { kind, to } : null
}

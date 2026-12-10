// 链接的解析与命名:指南里的每条链接都要落到真实目标上,并带一个读得懂的中文名称。
//
// 站内链接走 URL hash(#/guide/<id>、#/module/<id>),刷新、分享、浏览器前进后退都能回到同一处;
// 外部数据源链接直接指向 sources.js 里登记的站点。
import { MODULES } from './modules.js'
import { GUIDES } from './guides.js'
import { DATA_SOURCES } from './sources.js'

const find = (list, id) => list.find((item) => item.id === id) || null

export const moduleById = (id) => find(MODULES, id)
export const guideById = (id) => find(GUIDES, id)
export const sourceById = (id) => find(DATA_SOURCES, id)

// 模块 → 指南:每个模块对应的那篇使用指南(入口按钮据此决定打开哪一篇)
export const guideForModule = (moduleId) => GUIDES.find((g) => g.module === moduleId) || null

export const guideHref = (id) => `#/guide/${id}`
export const moduleHref = (id) => `#/module/${id}`

// 链接 → 目标对象;目标不存在时返回 null,调用方据此不渲染坏链接
export function resolveLink(link) {
  if (!link) return null
  if (link.kind === 'module') return moduleById(link.to)
  if (link.kind === 'guide') return guideById(link.to)
  if (link.kind === 'source') return sourceById(link.to)
  return null
}

export function linkHref(link) {
  const target = resolveLink(link)
  if (!target) return null
  if (link.kind === 'module') return moduleHref(target.id)
  if (link.kind === 'guide') return guideHref(target.id)
  return target.url
}

// 可访问名称:站内链接就是可见文字;外链注明会打开新窗口
export function linkName(link) {
  if (!link) return ''
  return link.kind === 'source' ? `${link.label}（新窗口打开）` : link.label
}

// 直接 spread 到 <a> 上的属性;外链固定新窗口打开,并带 noopener/noreferrer
export function linkProps(link) {
  const href = linkHref(link)
  if (!href) return null
  if (link.kind !== 'source') return { href }
  return { href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': linkName(link) }
}

// location.hash → { kind, to };空 hash、非法路径、未知目标都返回 null
export function parseHash(hash) {
  const m = /^#\/(module|guide)\/([a-z0-9-]+)$/.exec(String(hash || ''))
  if (!m) return null
  const [, kind, to] = m
  return resolveLink({ kind, to }) ? { kind, to } : null
}

// 全部链接的扁平视图(带出处),测试用
export function allLinks() {
  return GUIDES.flatMap((g) => g.links.map((link) => ({ from: g.id, ...link })))
}

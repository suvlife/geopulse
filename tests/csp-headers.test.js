// public/_headers 的 CSP 自检：只钉住「浏览器真的会发请求、且被漏放行就会静默失效」的来源。
//
// 1) connect-src 必须放行 data:：deck.gl 的 IconLayer 图标图集是 data:image/svg+xml，
//    @loaders.gl 的 fetchFile 对 data: URL 走 fetch()，受 connect-src 约束；
//    漏放行会让飞机 / 船舶图标图集加载失败。
// 2) 底图域必须完整：CARTO 的 style.json 由 basemaps.cartocdn.com 提供，
//    但其 tiles / glyphs / sprite 全部指向 tiles.basemaps.cartocdn.com（CSP 主机匹配不含子域）。
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const headers = read('public/_headers')
const cspLine = headers.split(/\r?\n/).find((l) => /^\s*Content-Security-Policy:/i.test(l)) || ''
const directives = {}
for (const part of cspLine.replace(/^\s*Content-Security-Policy:\s*/i, '').split(';')) {
  const [name, ...sources] = part.trim().split(/\s+/)
  if (name) directives[name.toLowerCase()] = sources
}

// CSP 主机匹配：精确主机，或 *.example.com（只覆盖子域，不覆盖裸域）
const allows = (list, host) => (list || []).some((s) => {
  const m = /^https:\/\/(\*\.)?([a-zA-Z0-9.-]+)$/.exec(s)
  if (!m) return false
  return m[1] ? host.endsWith(`.${m[2]}`) : host === m[2]
})

// 底图 / 瓦片主机：src 里真实写出的地址（含模板主机族 rt${i} / webrd0${i} 展开）
const TILE_FILES = ['src/utils/basemaps.js', 'src/layers/satelliteLayers.js']
const literalHosts = (src) =>
  [...src.matchAll(/https:\/\/([a-zA-Z0-9.-]+)(?![a-zA-Z0-9.${])/g)].map((m) => m[1])
const templateHosts = (src) => {
  const out = []
  for (const m of src.matchAll(/\[([\d,\s]+)\]\.map\(\(i\)\s*=>\s*`https:\/\/([^`]*)`/g)) {
    const indices = m[1].split(',').map((s) => s.trim()).filter(Boolean)
    const [pre, post] = m[2].split('/')[0].split('${i}')
    for (const i of indices) out.push(`${pre}${i}${post}`)
  }
  return out
}

const tileHosts = new Set()
for (const file of TILE_FILES) {
  const src = read(file)
  for (const h of literalHosts(src)) tileHosts.add(h)
  for (const h of templateHosts(src)) tileHosts.add(h)
}

// style.json 间接主机：basemaps.cartocdn.com 的 style 里 tiles / glyphs / sprite 指向的主机
const STYLE_INDIRECT = { 'basemaps.cartocdn.com': ['tiles.basemaps.cartocdn.com'] }
for (const [styleHost, indirect] of Object.entries(STYLE_INDIRECT)) {
  if (tileHosts.has(styleHost)) indirect.forEach((h) => tileHosts.add(h))
}

describe('CSP：deck.gl 图标图集', () => {
  it('connect-src 放行 data:（IconLayer 图标图集经 loaders.gl fetch(data:) 加载）', () => {
    expect(directives['connect-src'], '缺少 connect-src').toBeTruthy()
    expect(directives['connect-src']).toContain('data:')
  })

  it('script-src 不因图标图集而放宽（仍只有同源脚本）', () => {
    expect(directives['script-src']).toEqual(["'self'"])
  })
})

describe('CSP：底图域覆盖', () => {
  it('解析到了底图主机（防止扫描口径被改坏后静默通过）', () => {
    expect(tileHosts.has('basemaps.cartocdn.com')).toBe(true)
    expect(tileHosts.has('tiles.basemaps.cartocdn.com')).toBe(true)
    expect(tileHosts.size).toBeGreaterThanOrEqual(10)
  })

  it.each([...tileHosts].sort())('%s 在 connect-src 与 img-src 都放行', (host) => {
    expect(allows(directives['connect-src'], host), `${host} 未被 connect-src 放行`).toBe(true)
    expect(allows(directives['img-src'], host), `${host} 未被 img-src 放行`).toBe(true)
  })

  it('CSP 单行不超过 Cloudflare Pages 的 2000 字符上限', () => {
    expect(cspLine.length).toBeLessThan(2000)
  })
})

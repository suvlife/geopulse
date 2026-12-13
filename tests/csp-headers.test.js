// public/_headers 的 CSP 自检：只钉住「浏览器真的会发请求、且被漏放行就会静默失效」的来源。
//
// 1) connect-src 必须放行 data:：deck.gl 的 IconLayer 图标图集是 data:image/svg+xml，
//    @loaders.gl 的 fetchFile 对 data: URL 走 fetch()，受 connect-src 约束；
//    漏放行会让飞机 / 船舶图标图集加载失败。
// 2) 底图域必须完整：CARTO 的 style.json 由 basemaps.cartocdn.com 提供，
//    但其 tiles / glyphs / sprite 全部指向 tiles.basemaps.cartocdn.com（CSP 主机匹配不含子域）。
// 3) 红线：script-src 绝不能出现 'unsafe-inline' / data: / *，也不允许写死的 nonce
//    （静态 nonce 会随响应头公开，等同于公开的 'unsafe-inline'）。
// 4) 第三方主机「不多不少」：img-src / connect-src 的白名单必须恰好等于仓库里真实用到的集合，
//    多放一个就是白给攻击面，漏放一个就是线上功能静默失效。
// 5) 照片主机：Worker /photo 返回的 planespotters 缩略图真实主机是 t.plnspttrs.net，
//    *.planespotters.net 匹配不到它（F6 的根因）；用离线 fixture 钉住，上游换主机时这里会红。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const headers = read('public/_headers')
const cspLines = headers.split(/\r?\n/).filter((l) => /^\s*Content-Security-Policy:/i.test(l))
const cspLine = cspLines[0] || ''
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

// ── 白名单期望值：第三方主机必须「不多不少」 ──────────────────────
const thirdParty = (list) => (list || []).filter((s) => /^(https|wss):\/\//.test(s))
const asHttps = (host) => `https://${host}`

const IMG_HOSTS = new Set([
  'https://upload.wikimedia.org', // 卫星照片（src/data/satPhotos.js，Wikimedia Commons）
  'https://*.planespotters.net', // 照片详情页所在域
  'https://t.plnspttrs.net', // /photo 缩略图的真实主机（F6；不是 planespotters.net 的子域）
  ...[...tileHosts].map(asHttps),
])

const CONNECT_HOSTS = new Set([
  'https://data.istrongcloud.com',
  'https://geopulse-api.guofeng.me',
  'wss://geopulse-api.guofeng.me',
  'https://earthquake.usgs.gov',
  'https://api.adsbdb.com',
  ...[...tileHosts].map(asHttps),
])

describe('CSP：deck.gl 图标图集', () => {
  it('connect-src 放行 data:（IconLayer 图标图集经 loaders.gl fetch(data:) 加载）', () => {
    expect(directives['connect-src'], '缺少 connect-src').toBeTruthy()
    expect(directives['connect-src']).toContain('data:')
  })

  it('script-src 不因图标图集而放宽（不放行 data: / blob:）', () => {
    expect(directives['script-src']).not.toContain('data:')
    expect(directives['script-src']).not.toContain('blob:')
  })
})

describe('CSP：红线（script-src 不得放宽）', () => {
  it('_headers 里只有一份权威 CSP 定义', () => {
    expect(cspLines).toHaveLength(1)
  })

  it("script-src 不含 'unsafe-inline' / 'unsafe-eval' / 'unsafe-hashes' / data: / *", () => {
    const sources = directives['script-src'] || []
    for (const banned of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", 'data:', 'blob:', '*', 'https:', 'http:']) {
      expect(sources, `script-src 出现了 ${banned}`).not.toContain(banned)
    }
  })

  it('script-src 不含写死的 nonce（静态 nonce 随响应头公开，等同 unsafe-inline）', () => {
    expect((directives['script-src'] || []).some((s) => s.startsWith("'nonce-"))).toBe(false)
  })

  it('script-src 精确放行：同源 + Cloudflare Web Analytics beacon 一个主机', () => {
    expect(directives['script-src']).toEqual(["'self'", 'https://static.cloudflareinsights.com'])
  })

  it("default-src 仍是 'self'（没有给任何第三方开默认口子）", () => {
    expect(directives['default-src']).toEqual(["'self'"])
  })
})

describe('CSP：收口指令必须保留', () => {
  it("frame-src 'none' / object-src 'none' / base-uri 'self' / frame-ancestors 'self'", () => {
    expect(directives['frame-src']).toEqual(["'none'"])
    expect(directives['object-src']).toEqual(["'none'"])
    expect(directives['base-uri']).toEqual(["'self'"])
    expect(directives['frame-ancestors']).toEqual(["'self'"])
  })

  it("form-action 'self'，且没有留下 Report-Only 影子定义", () => {
    expect(directives['form-action']).toEqual(["'self'"])
    expect(headers).not.toMatch(/Content-Security-Policy-Report-Only/i)
  })
})

describe('CSP：第三方主机白名单不多不少', () => {
  it('img-src 的第三方主机恰好等于期望集合', () => {
    expect(new Set(thirdParty(directives['img-src']))).toEqual(IMG_HOSTS)
  })

  it('connect-src 的第三方主机恰好等于期望集合', () => {
    expect(new Set(thirdParty(directives['connect-src']))).toEqual(CONNECT_HOSTS)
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

// Worker /photo?hex=… 的真实响应（2026-12-13 线上抓取，只保留与 CSP 有关的字段；
// photographer 是个人信息，不进仓库）。离线 fixture：测试不依赖外网。
// 上游若换了图片主机（例如分片到别的子域），把新响应补进来这里就会红。
const PHOTO_FIXTURES = {
  '3c644a': {
    photos: [
      {
        id: '2011672',
        thumbnail: { src: 'https://t.plnspttrs.net/02041/2011672_a07f025d3e_t.jpg', size: { width: 200, height: 133 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/02041/2011672_a07f025d3e_280.jpg', size: { width: 420, height: 280 } },
        link: 'https://www.planespotters.net/photo/2011672/d-aibj-lufthansa-airbus-a319-112?utm_source=api',
      },
    ],
  },
  '40621d': {
    photos: [
      {
        id: '1960423',
        thumbnail: { src: 'https://t.plnspttrs.net/07336/1960423_d20ceaea92_t.jpg', size: { width: 200, height: 133 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/07336/1960423_d20ceaea92_280.jpg', size: { width: 420, height: 280 } },
        link: 'https://www.planespotters.net/photo/1960423/g-stbc-british-airways-boeing-777-36ner?utm_source=api',
      },
    ],
  },
  '4ca7b5': {
    photos: [
      {
        id: '1787965',
        thumbnail: { src: 'https://t.plnspttrs.net/36399/1787965_df6e0c7e16_t.jpg', size: { width: 200, height: 113 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/36399/1787965_df6e0c7e16_280.jpg', size: { width: 498, height: 280 } },
        link: 'https://www.planespotters.net/photo/1787965/ei-efz-ryanair-boeing-737-8as-wl?utm_source=api',
      },
    ],
  },
  '4cafd1': {
    photos: [
      {
        id: '1946320',
        thumbnail: { src: 'https://t.plnspttrs.net/35086/1946320_12dd7fb351_t.jpg', size: { width: 200, height: 133 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/35086/1946320_12dd7fb351_280.jpg', size: { width: 420, height: 280 } },
        link: 'https://www.planespotters.net/photo/1946320/ei-gxl-ryanair-boeing-737-8as-wl?utm_source=api',
      },
    ],
  },
  '76ce41': {
    photos: [
      {
        id: '307333',
        thumbnail: { src: 'https://t.plnspttrs.net/08530/307333_8fa32b2a4a_t.jpg', size: { width: 200, height: 133 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/08530/307333_8fa32b2a4a_280.jpg', size: { width: 420, height: 280 } },
        link: 'https://www.planespotters.net/photo/307333/9v-sra-singapore-airlines-boeing-777-212er?utm_source=api',
      },
    ],
  },
  '780a3c': {
    photos: [
      {
        id: '1970622',
        thumbnail: { src: 'https://t.plnspttrs.net/22037/1970622_aac53797a5_t.jpg', size: { width: 200, height: 133 } },
        thumbnail_large: { src: 'https://t.plnspttrs.net/22037/1970622_aac53797a5_280.jpg', size: { width: 420, height: 280 } },
        link: 'https://www.planespotters.net/photo/1970622/b-kqj-cathay-pacific-boeing-777-367er?utm_source=api',
      },
    ],
  },
}

// 前端取的是 thumbnail_large.src || thumbnail.src（src/hooks/useFlights.js），
// 两者都要能过 img-src。
const photoImageHosts = new Set()
for (const body of Object.values(PHOTO_FIXTURES)) {
  for (const photo of body.photos || []) {
    for (const key of ['thumbnail', 'thumbnail_large']) {
      const src = photo[key]?.src
      if (src) photoImageHosts.add(new URL(src).host)
    }
  }
}

describe('CSP：飞机照片主机（F6）', () => {
  it('fixture 解析出了图片主机（防止 fixture 被改空后静默通过）', () => {
    expect(photoImageHosts.size).toBeGreaterThan(0)
    expect([...photoImageHosts]).toContain('t.plnspttrs.net')
  })

  it.each([...photoImageHosts].sort())('/photo 返回的图片主机 %s 在 img-src 放行', (host) => {
    expect(allows(directives['img-src'], host), `${host} 未被 img-src 放行`).toBe(true)
  })

  it('守卫真的会拦住漏放行：不在白名单的主机不被 allows() 接受', () => {
    expect(allows(directives['img-src'], 'images.example.com')).toBe(false)
  })

  it('*.planespotters.net 不覆盖 t.plnspttrs.net（F6 根因，防止把根因改回去）', () => {
    expect(allows(['https://*.planespotters.net'], 't.plnspttrs.net')).toBe(false)
  })
})

const SAT_PHOTO_FILE = 'src/data/satPhotos.js'
const satPhotoUrls = [...read(SAT_PHOTO_FILE).matchAll(/https:\/\/[^\s'"]+/g)].map((m) => m[0])
const satPhotoHosts = new Set(satPhotoUrls.map((url) => new URL(url).host))

describe('CSP：卫星照片主机', () => {
  it('仓库里确实有卫星照片（防止扫描口径被改坏后静默通过）', () => {
    expect(satPhotoUrls.length).toBeGreaterThan(0)
  })

  it('卫星照片 URL 不带端口、不带子域（img-src 里精确放行 upload.wikimedia.org 即可）', () => {
    for (const url of satPhotoUrls) {
      const parsed = new URL(url)
      expect(parsed.port, `${url} 带端口`).toBe('')
      expect(parsed.host, `${url} 主机变了`).toBe('upload.wikimedia.org')
    }
  })

  it.each([...satPhotoHosts].sort())('卫星照片主机 %s 在 img-src 放行', (host) => {
    expect(allows(directives['img-src'], host), `${host} 未被 img-src 放行`).toBe(true)
  })
})

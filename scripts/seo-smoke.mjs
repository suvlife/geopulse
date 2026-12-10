// SEO 冒烟检查:验证构建产物里的 robots.txt / sitemap.xml / 404.html / _headers 与首页 meta。
// 用法:node scripts/seo-smoke.mjs [产物目录,默认 dist](先 npm run build)
// 退出码:0 = 无失败项(可有警告);1 = 有失败项或产物目录不存在
// 只用 Node 内置模块,本地与 CI 结果一致;检查的是文件内容,线上状态码与响应头需另行验证。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = resolve(root, process.argv[2] || 'dist')

if (!existsSync(target) || !statSync(target).isDirectory()) {
  console.error(`✗ 产物目录不存在:${target}\n  先运行 npm run build,或用参数指定目录`)
  process.exit(1)
}
console.log(`SEO 冒烟检查:${target}`)

// ── 计数与输出 ──────────────────────────────────────────────
let passed = 0, warnings = 0, failures = 0

function section(title) { console.log(`\n${title}`) }
function ok(name, detail = '') { passed++; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`) }
function fail(name, detail = '') { failures++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
function warn(name, detail = '') { warnings++; console.log(`  ! ${name}${detail ? ` — ${detail}` : ''}`) }
// 硬性检查:不满足记失败
function check(cond, name, detail = '') { if (cond) ok(name, detail); else fail(name, detail); return !!cond }
// 软性检查:不满足只记警告
function soft(cond, name, detail = '') { if (cond) ok(name, detail); else warn(name, detail) }

// ── 解析辅助(正则足够:这些文件都是自己写的,不需要完整解析器) ──
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" }
const decode = (s) => s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e) => ENTITIES[e])

function toUrl(s) {
  try { return new URL(s) } catch { return null }
}

function isFile(p) { return existsSync(p) && statSync(p).isFile() }
function isDir(p) { return existsSync(p) && statSync(p).isDirectory() }

function read(rel) {
  const p = join(target, rel)
  return isFile(p) ? readFileSync(p, 'utf8') : null
}

function attrs(tag) {
  const out = {}
  for (const m of tag.matchAll(/([^\s"'>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return out
}

// <meta> 的 name / property / http-equiv → content
function metaMap(html) {
  const out = {}
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0])
    const key = (a.property || a.name || a['http-equiv'] || '').toLowerCase()
    if (key && a.content != null) out[key] = a.content
  }
  return out
}

function linkList(html) {
  return [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0]))
}

function titleOf(html) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return m ? decode(m[1]).trim() : ''
}

// 站内引用(src / href 以单斜杠开头)
function refList(html) {
  return [...html.matchAll(/\b(?:src|href)\s*=\s*["'](\/[^"']*)["']/g)].map((m) => m[1])
}

// 站内引用是否落到产物里的真实文件;目录按 index.html 处理
function refExists(ref) {
  let p = ref.split(/[?#]/)[0]
  try { p = decodeURIComponent(p) } catch { return false }
  if (!p || p === '/') p = '/index.html'
  else if (p.endsWith('/')) p += 'index.html'
  const full = resolve(target, `.${p}`)
  return full.startsWith(target + sep) && isFile(full)
}

// _headers:路径行(顶格)+ 缩进的 "Name: value"
function parseHeaders(text) {
  const blocks = []
  const problems = []
  let cur = null
  text.split(/\r?\n/).forEach((raw, i) => {
    if (raw.includes('\t')) problems.push(`第 ${i + 1} 行含制表符(请用空格缩进)`)
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    if (/^\s/.test(raw)) {
      const m = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line)
      if (!m) { problems.push(`第 ${i + 1} 行不是 "Name: value":${line}`); return }
      if (!cur) { problems.push(`第 ${i + 1} 行的头没有所属路径`); return }
      const name = m[1].toLowerCase()
      const value = m[2].trim()
      if (!value) { problems.push(`第 ${i + 1} 行 ${m[1]} 的值为空`); return }
      cur.headers[name] = cur.headers[name] ? `${cur.headers[name]}, ${value}` : value
    } else {
      if (!line.startsWith('/')) { problems.push(`第 ${i + 1} 行既不是路径也不是注释:${line}`); return }
      cur = { path: line, headers: {} }
      blocks.push(cur)
    }
  })
  return { blocks, problems }
}

// ── index.html ──────────────────────────────────────────────
section('index.html')
const index = read('index.html')
let canonical = ''
let indexMetas = {}
if (check(index != null, 'index.html 存在')) {
  const html = index
  indexMetas = metaMap(html)
  const title = titleOf(html)
  check(/<html\b[^>]*\slang\s*=\s*["'][a-zA-Z-]+["']/i.test(html), 'html[lang] 已声明')
  check(title.length > 0, 'title 非空', title)
  soft(title.length <= 60, 'title 不超过 60 字符', `${title.length} 字符`)
  const desc = indexMetas.description || ''
  check(desc.length > 0, 'meta description 存在', desc)
  soft(desc.length >= 50 && desc.length <= 160, 'description 在 50–160 字符', `${desc.length} 字符`)
  check(/<meta\b[^>]*charset\s*=\s*["']?utf-8/i.test(html), 'charset 为 utf-8')
  check(/<meta\b[^>]*name\s*=\s*["']viewport["']/i.test(html), 'viewport 存在')
  check(!/\bnoindex\b/i.test(indexMetas.robots || ''), '首页未被 noindex', indexMetas.robots || '未设置(默认 index)')

  canonical = (linkList(html).find((l) => (l.rel || '').toLowerCase() === 'canonical') || {}).href || ''
  const cu = toUrl(canonical)
  check(!!cu && cu.protocol === 'https:' && !cu.search && !cu.hash, 'canonical 是 https 绝对地址且不带参数', canonical || '缺失')

  for (const k of ['og:title', 'og:description', 'og:type', 'og:url']) {
    check(!!indexMetas[k], `meta ${k} 存在`, indexMetas[k] || '缺失')
  }
  check(['summary', 'summary_large_image'].includes(indexMetas['twitter:card']), 'twitter:card 合法', indexMetas['twitter:card'] || '缺失')
  if (indexMetas['og:image']) check(/^https?:\/\//.test(indexMetas['og:image']), 'og:image 是绝对 URL', indexMetas['og:image'])
  else warn('og:image 未配置', '社交分享没有预览图')

  // JSON-LD:存在就必须能解析、结构完整,且 url 与 canonical 一致
  const ldBlocks = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  ldBlocks.forEach((raw, i) => {
    let parsed
    try { parsed = JSON.parse(raw) } catch (e) { fail(`JSON-LD #${i + 1} 可解析`, e.message); return }
    // 顶层(或数组的每个元素)带 @context;节点可以平铺,也可以放在 @graph 里,每个节点必须有 @type
    const roots = Array.isArray(parsed) ? parsed : [parsed]
    const nodes = roots.flatMap((n) => (Array.isArray(n?.['@graph']) ? n['@graph'] : [n]))
    const wellFormed = roots.every((n) => n && typeof n === 'object' && n['@context'])
      && nodes.length > 0 && nodes.every((n) => n && typeof n === 'object' && n['@type'])
    if (check(wellFormed, `JSON-LD #${i + 1} 结构完整(顶层 @context,每个节点 @type)`, `${nodes.length} 个节点`)) {
      const urls = nodes.map((n) => n.url).filter((u) => typeof u === 'string')
      if (urls.length) check(urls.includes(canonical), `JSON-LD #${i + 1} 的 url 与 canonical 一致`, urls.join(', '))
    }
  })

  // 站内引用必须落到真实文件:防止指向未构建的源码或丢失的静态资源
  const refs = refList(html)
  const missing = refs.filter((r) => !refExists(r))
  check(missing.length === 0, '首页引用的站内资源都存在', missing.join(', '))
  check(!refs.some((r) => r.startsWith('/src/')), '首页不含未构建的 /src/ 引用')
  check(refs.some((r) => /^\/assets\/[^/]+\.js$/.test(r)), '首页引用了构建后的 /assets/*.js')
  soft(refs.some((r) => /^\/assets\/[^/]+\.css$/.test(r)), '首页引用了构建后的 /assets/*.css')
}

// ── robots.txt ──────────────────────────────────────────────
section('robots.txt')
const robots = read('robots.txt')
let sitemapUrl = ''
if (check(robots != null, 'robots.txt 存在')) {
  let groups = 0, starGroup = false, disallowAll = false, blockedAssets = false
  const sitemapLines = []
  robots.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) return
    const c = line.indexOf(':')
    if (c < 0) { fail(`robots.txt 第 ${i + 1} 行无法解析`, line); return }
    const field = line.slice(0, c).trim().toLowerCase()
    const value = line.slice(c + 1).trim()
    if (field === 'user-agent') {
      if (!value) { fail(`robots.txt 第 ${i + 1} 行 User-agent 为空`); return }
      groups++
      starGroup = value === '*'
    } else if (field === 'allow' || field === 'disallow') {
      if (value && !value.startsWith('/')) { fail(`robots.txt 第 ${i + 1} 行 ${field} 路径必须以 / 开头`, value); return }
      if (field === 'disallow' && starGroup) {
        if (value === '/') disallowAll = true
        if (value === '/assets' || value.startsWith('/assets/')) blockedAssets = true
      }
    } else if (field === 'sitemap') {
      sitemapLines.push(value)
    } else {
      warn(`robots.txt 第 ${i + 1} 行:未知指令`, field)
    }
  })
  check(groups > 0, '至少有一个 User-agent 分组')
  check(!disallowAll, '没有用 Disallow: / 屏蔽全站')
  check(!blockedAssets, '没有屏蔽渲染资源 /assets/')
  check(sitemapLines.length > 0, '声明了 Sitemap')
  for (const s of sitemapLines) {
    const u = toUrl(s)
    if (check(!!u && /^https?:$/.test(u.protocol), 'Sitemap 是绝对 URL', s) && !sitemapUrl) sitemapUrl = s
  }
  const su = toUrl(sitemapUrl)
  if (su) check(refExists(su.pathname), 'Sitemap 指向的文件在产物里存在', su.pathname)
}

// ── sitemap.xml ─────────────────────────────────────────────
section('sitemap.xml')
const sitemap = read('sitemap.xml')
const sitemapLocs = []
if (check(sitemap != null, 'sitemap.xml 存在')) {
  check(/^\s*<\?xml\s+version\s*=\s*["']1\.0["']/.test(sitemap), '有 XML 声明')
  check(/<urlset\b[^>]*xmlns\s*=\s*["']http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9["']/.test(sitemap), 'urlset 命名空间正确')
  const urls = [...sitemap.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)].map((m) => m[1])
  check(urls.length > 0, '至少有一个 <url>', `${urls.length} 个`)
  const seen = new Set()
  urls.forEach((block, i) => {
    const n = `url #${i + 1}`
    const loc = decode((/<loc>([\s\S]*?)<\/loc>/i.exec(block)?.[1] || '').trim())
    const u = toUrl(loc)
    if (!check(!!u && /^https?:$/.test(u.protocol) && !u.hash, `${n} 的 loc 是绝对 URL`, loc || '缺失')) return
    check(!u.search, `${n} 的 loc 不带查询参数`, loc)
    check(!seen.has(u.href), `${n} 的 loc 不重复`, loc)
    seen.add(u.href)
    sitemapLocs.push(u)
    const lastmod = /<lastmod>([\s\S]*?)<\/lastmod>/i.exec(block)?.[1]?.trim()
    if (lastmod == null) return
    const t = Date.parse(lastmod)
    check(/^\d{4}-\d{2}-\d{2}(T|$)/.test(lastmod) && !Number.isNaN(t), `${n} 的 lastmod 是 W3C 日期`, lastmod)
    soft(t <= Date.now() + 864e5, `${n} 的 lastmod 不在未来`, lastmod)
  })
}

// ── 404.html ────────────────────────────────────────────────
section('404.html')
const notFound = read('404.html')
if (check(notFound != null, '404.html 存在')) {
  const title = titleOf(notFound)
  check(title.length > 0, 'title 非空', title)
  const robotsMeta = metaMap(notFound).robots || ''
  check(/\bnoindex\b/i.test(robotsMeta), 'meta robots 含 noindex', robotsMeta || '缺失')
  check(/<a\b[^>]*href\s*=\s*["']\/["']/.test(notFound), '有返回首页的链接(href="/")')
  const external = [...notFound.matchAll(/\b(?:src|href)\s*=\s*["'](?:https?:)?\/\/[^"']+["']/gi)].map((m) => m[0])
  check(external.length === 0, '不依赖外部资源', external.join(' '))
  const buildRefs = refList(notFound).filter((r) => /^\/(src|assets)\//.test(r))
  check(buildRefs.length === 0, '不引用 /src/ 或 /assets/(public 下的文件不会被 Vite 处理)', buildRefs.join(' '))
  soft(!/@import|url\(\s*["']?(?:https?:)?\/\//i.test(notFound), 'CSS 不引用外部样式或图片')
}

// ── _headers ────────────────────────────────────────────────
section('_headers')
const headers = read('_headers')
if (check(headers != null, '_headers 存在')) {
  const { blocks, problems } = parseHeaders(headers)
  check(problems.length === 0, '语法:路径行 + 缩进的 Name: value', problems.join('; '))
  const byPath = new Map()
  for (const b of blocks) byPath.set(b.path, b)
  check(byPath.size === blocks.length, '没有重复的路径规则')

  const all = byPath.get('/*')
  if (check(!!all, '有 /* 全局规则')) {
    for (const h of ['x-content-type-options', 'x-frame-options', 'referrer-policy']) {
      check(!!all.headers[h], `/* 含 ${h}`, all.headers[h] || '缺失')
    }
    check(!/\bnoindex\b/i.test(all.headers['x-robots-tag'] || ''), '/* 没有 X-Robots-Tag: noindex')
  }
  const assets = byPath.get('/assets/*')
  if (check(!!assets, '有 /assets/* 缓存规则')) {
    const cc = assets.headers['cache-control'] || ''
    const maxAge = Number((/max-age\s*=\s*(\d+)/i.exec(cc) || [])[1] || 0)
    check(/\bimmutable\b/i.test(cc) && maxAge >= 31536000, '/assets/* 长期缓存且 immutable', cc || '缺失')
  }
  for (const p of ['/', '/index.html']) {
    const b = byPath.get(p)
    if (check(!!b, `有 ${p} 缓存规则`)) {
      const cc = b.headers['cache-control'] || ''
      check(/\bmust-revalidate\b/i.test(cc), `${p} 每次校验(must-revalidate)`, cc || '缺失')
    }
  }
  const data = byPath.get('/data/*')
  if (check(!!data, '有 /data/* 缓存规则')) {
    check(!!data.headers['cache-control'], '/data/* 设置了 Cache-Control', data.headers['cache-control'] || '缺失')
  }
}

// ── 跨文件一致性 ────────────────────────────────────────────
section('跨文件一致性')
const origins = new Map()
if (canonical) origins.set('canonical', toUrl(canonical)?.origin)
if (indexMetas['og:url']) origins.set('og:url', toUrl(indexMetas['og:url'])?.origin)
if (sitemapUrl) origins.set('robots.txt Sitemap', toUrl(sitemapUrl)?.origin)
if (sitemapLocs.length) origins.set('sitemap.xml loc', sitemapLocs[0].origin)
check(new Set(origins.values()).size === 1, 'canonical / og:url / robots.txt / sitemap.xml 用同一个域名',
  [...origins].map(([k, v]) => `${k}=${v}`).join(' '))
if (canonical && sitemapLocs.length) {
  check(sitemapLocs.some((u) => u.href === toUrl(canonical).href), 'canonical 指向的地址在 sitemap 里')
}

// ── 构建产物 ────────────────────────────────────────────────
section('构建产物')
const assetsDir = join(target, 'assets')
if (check(isDir(assetsDir), 'assets/ 目录存在')) {
  const files = readdirSync(assetsDir)
  check(files.some((f) => f.endsWith('.js')), 'assets/ 含 JS 产物')
  check(files.some((f) => f.endsWith('.css')), 'assets/ 含 CSS 产物')
  soft(!files.some((f) => f.endsWith('.map')), 'assets/ 不含 source map')
}

console.log(`\n${failures ? '✗' : '✓'} 通过 ${passed} 项,警告 ${warnings} 项,失败 ${failures} 项`)
process.exitCode = failures ? 1 : 0

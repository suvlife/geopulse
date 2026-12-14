#!/usr/bin/env node
// 首屏资源 / 响应头策略 / 可抓取性验收脚本(零依赖,Node ≥ 18)
//
// 用法
//   node scripts/seo-report.mjs                 文本报告;存在 dist/ 时检查构建产物,否则只做源码级检查
//   node scripts/seo-report.mjs --json          输出 JSON(供 CI 消费)
//   node scripts/seo-report.mjs --dist <dir>    指定构建产物目录(默认 ./dist)
//   node scripts/seo-report.mjs --headers <f>   指定 _headers 文件(默认 ./public/_headers)
//   node scripts/seo-report.mjs --self-test     CSP 主机匹配语义自测(不读文件)
//
// 退出码:存在 FAIL 时为 1,否则为 0;WARN / INFO / SKIP 不影响退出码。
//
// 级别   FAIL 策略或预算被破坏,必须修   WARN 建议优化   INFO 仅供参考   SKIP 缺少前置条件
//
// 检查项
//   安全头    _headers 语法(按 Cloudflare Pages 的解析规则)、/* 下的安全头、Permissions-Policy 与代码用法的交叉核对
//   CSP       指令与来源的合法性;src/ 中实际引用的第三方源是否都被放行;打包产物是否与 script-src / worker-src 相容
//   缓存      每个路径的 Cache-Control 是否与"内容是否带哈希"相符;命中规则之间是否重复定义同一响应头
//   首屏资源  dist/index.html 引用的 JS / CSS / worker 的体积(gzip)与渲染阻塞情况;无产物时退化为源码级检查
//   可抓取性  不执行 JS 时能读到的内容:title / description / canonical / 标题 / 正文 / robots.txt
//
// 元信息内容本身(title 文案、Open Graph、JSON-LD 与仓库事实的一致性)由 scripts/seo-meta-check.mjs 检查;
// robots.txt / sitemap.xml / 404.html 的内容由 scripts/seo-smoke.mjs 检查,本脚本只做存在性核对。
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { gzipSync, brotliCompressSync, constants as zlibConst } from 'node:zlib'
import { join, relative, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
// 首屏体积硬门禁的唯一事实来源:与 tests/first-screen-budget.mjs 共用同一基线,
// 避免本脚本另写一份(原先 450 KB)与正式基线(2026-12-14 主控裁决 603.50 KB gzip /
// 2085.50 KB raw)不一致而导致 CI 对已达标的产物判 FAIL。
import { BASELINE_GZIP_KB, BASELINE_RAW_KB, measureFirstScreen } from '../tests/first-screen-budget.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = '用法: node scripts/seo-report.mjs [--json] [--self-test] [--dist <目录>] [--headers <文件>]'

// ── 预算:首屏静态资源(gzip 后)────────────────────────────────
const BUDGET = {
  // 450 KB 保留为优化建议阈值(仅 WARN),不再是硬门禁
  jsGzipWarn: 450 * 1024,
  cssGzipWarn: 100 * 1024,
  htmlGzipWarn: 15 * 1024,
  requestsWarn: 10,
}

// ── 源码里扫不到、只能手工登记的运行时来源 ─────────────────────
// Worker 返回给前端的资源地址不会出现在 src/ 里。Worker 换了图床,这里和 _headers 要同步改。
const RUNTIME_ORIGINS = [
  { scheme: 'https', host: 't.plnspttrs.net', directive: 'img-src', why: '航班照片缩略图(Worker /photo 透传 planespotters 的真实 CDN 主机,不是 planespotters.net 子域)' },
]

// ── 浏览器 API → Permissions-Policy 特性 ──────────────────────
const FEATURE_APIS = {
  geolocation: /\bnavigator\.geolocation\b/,
  camera: /\bgetUserMedia\b/,
  microphone: /\bgetUserMedia\b/,
  payment: /\bPaymentRequest\b/,
  usb: /\bnavigator\.usb\b/,
  accelerometer: /\bDeviceMotionEvent\b/,
  gyroscope: /\bDeviceOrientationEvent\b/,
  magnetometer: /\bMagnetometer\b/,
}

// ── 结果收集 ─────────────────────────────────────────────────
const results = []
const metrics = {}
const add = (section, level, title, detail = '') => { results.push({ section, level, title, detail }) }

const ICON = { pass: '✓', warn: '⚠', fail: '✗', info: '·', skip: '–' }
const COLOR = { pass: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', info: '\x1b[90m', skip: '\x1b[90m' }

const fmtKB = (n) => `${(n / 1024).toFixed(1)} KB`
const fmtTTL = (n) => (n >= 86400 ? `${n / 86400} 天` : n >= 3600 ? `${n / 3600} 小时` : `${n} 秒`)
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function parseArgs(argv) {
  const opts = { dist: join(ROOT, 'dist'), headers: join(ROOT, 'public', '_headers'), json: false, help: false, selfTest: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--self-test') opts.selfTest = true
    else if (a === '--dist' || a === '--headers') {
      const v = argv[++i]
      if (!v) { console.error(`${a} 需要一个参数\n${USAGE}`); process.exit(2) }
      opts[a.slice(2)] = resolve(v)
    } else {
      console.error(`未知参数:${a}\n${USAGE}`)
      process.exit(2)
    }
  }
  return opts
}

function walk(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

const toUrlPath = (base, file) => `/${relative(base, file).split(sep).join('/')}`

// ── _headers 解析 ────────────────────────────────────────────
// 与 Cloudflare Pages 的解析规则一致:# 注释;顶格以 / 或 * 开头的是路径规则;
// 其余行属于当前规则,按第一个冒号拆成响应头名和值。缩进不是必需的,也不能用 /* */ 写块注释。
function parseHeaders(text) {
  const rules = []
  const errors = []
  let cur = null
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '')
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    if (line.startsWith('/') || line.startsWith('*')) {
      cur = { path: trimmed, headers: [], line: i + 1 }
      rules.push(cur)
      return
    }
    if (!cur) { errors.push(`第 ${i + 1} 行:响应头出现在第一条路径规则之前`); return }
    const idx = trimmed.indexOf(':')
    if (idx <= 0) { errors.push(`第 ${i + 1} 行:既不是路径规则也不是 "Name: value"(${trimmed.slice(0, 40)})`); return }
    const name = trimmed.slice(0, idx).trim()
    const value = trimmed.slice(idx + 1).trim()
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) errors.push(`第 ${i + 1} 行:响应头名不合法(${name})`)
    if (!value) errors.push(`第 ${i + 1} 行:${name} 的值为空`)
    if (/[^\x20-\x7E]/.test(value)) errors.push(`第 ${i + 1} 行:${name} 的值含非 ASCII 字符`)
    if (cur.headers.some((h) => h.name.toLowerCase() === name.toLowerCase())) errors.push(`第 ${i + 1} 行:规则 ${cur.path} 内 ${name} 重复定义`)
    cur.headers.push({ name, value })
  })
  return { rules, errors }
}

// 路径规则里的 * 匹配任意字符序列(含 /)
function matchPath(pattern, path) {
  if (!pattern.includes('*')) return pattern === path
  return new RegExp(`^${pattern.split('*').map(escapeRe).join('.*')}$`).test(path)
}

function effectiveHeaders(rules, path) {
  const map = new Map()
  const conflicts = []
  for (const rule of rules) {
    if (!matchPath(rule.path, path)) continue
    for (const h of rule.headers) {
      const key = h.name.toLowerCase()
      if (map.has(key)) conflicts.push({ name: h.name, rules: [map.get(key).rule, rule.path] })
      map.set(key, { name: h.name, value: h.value, rule: rule.path })
    }
  }
  return { map, conflicts }
}

// ── Cache-Control ────────────────────────────────────────────
const CC_FLAGS = ['no-store', 'no-cache', 'must-revalidate', 'proxy-revalidate', 'public', 'private', 'immutable', 'no-transform']
const CC_NUMS = ['max-age', 's-maxage', 'stale-while-revalidate', 'stale-if-error']

function parseCacheControl(value) {
  const out = { flags: new Set(), nums: {}, errors: [] }
  for (const part of value.split(',')) {
    const t = part.trim()
    if (!t) continue
    const eq = t.indexOf('=')
    const key = (eq < 0 ? t : t.slice(0, eq)).trim().toLowerCase()
    const val = eq < 0 ? '' : t.slice(eq + 1).trim().replace(/^"|"$/g, '')
    if (CC_NUMS.includes(key)) {
      const n = Number(val)
      if (val === '' || !Number.isInteger(n) || n < 0) out.errors.push(`${key} 的值不合法(${val})`)
      else out.nums[key] = n
    } else if (CC_FLAGS.includes(key)) {
      if (val) out.errors.push(`${key} 不应带值`)
      else out.flags.add(key)
    } else {
      out.errors.push(`未知指令 ${t}`)
    }
  }
  return out
}

const HASH_RE = /-[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9]+)+$/

function classifyPath(path) {
  if (path === '/' || path === '/index.html') return 'entry'
  if (/\.html?$/i.test(path)) return 'html'
  if (path.startsWith('/assets/')) return HASH_RE.test(path) ? 'hashed' : 'unhashed-asset'
  return 'mutable'
}

function checkCache(rules, paths) {
  const S = '缓存'
  const uncovered = []
  let conflicts = 0
  for (const p of paths) {
    const eff = effectiveHeaders(rules, p)
    for (const c of eff.conflicts) {
      conflicts++
      add(S, 'fail', `${p}:${c.name} 在多条命中规则里重复定义`, `${c.rules.join(' 与 ')} — 结果取决于 Cloudflare 的优先级实现,应只保留一处`)
    }
    const kind = classifyPath(p)
    const cc = eff.map.get('cache-control')
    if (!cc) {
      if (kind === 'entry') add(S, 'fail', `${p}:没有显式 Cache-Control`, '文档入口必须每次验证,不能依赖平台默认值')
      else if (kind === 'html') add(S, 'info', `${p}:没有显式 Cache-Control`, 'Cloudflare 默认按非哈希资源处理(max-age=0, must-revalidate);按请求路径匹配,这条规则本来也覆盖不到 404 响应')
      else uncovered.push(p)
      continue
    }
    const { flags, nums, errors } = parseCacheControl(cc.value)
    if (errors.length) { add(S, 'fail', `${p}:Cache-Control 语法错误`, errors.join('; ')); continue }
    const ttl = nums['max-age']
    if (kind === 'entry' || kind === 'html') {
      const ok = flags.has('no-store') || flags.has('no-cache') || (ttl === 0 && (flags.has('must-revalidate') || flags.has('proxy-revalidate')))
      add(S, ok ? 'pass' : 'fail', `${p}:HTML ${ok ? '每次访问都验证' : '没有要求重新验证'}`, cc.value)
    } else if (kind === 'hashed') {
      const ok = flags.has('immutable') && ttl >= 31536000
      add(S, ok ? 'pass' : 'fail', `${p}:带哈希资源${ok ? '可永久缓存' : '没有设为 immutable 长缓存'}`, cc.value)
    } else if (kind === 'unhashed-asset') {
      add(S, flags.has('immutable') ? 'fail' : 'warn', `${p}:在 /assets/ 下但文件名没有内容哈希`, flags.has('immutable') ? 'immutable 会让旧内容永远不更新' : cc.value)
    } else if (flags.has('immutable')) {
      add(S, 'fail', `${p}:可变文件不应 immutable`, cc.value)
    } else if (ttl == null) {
      add(S, 'warn', `${p}:没有 max-age`, cc.value)
    } else if (ttl > 86400) {
      add(S, 'warn', `${p}:可变文件 TTL 超过 1 天`, cc.value)
    } else {
      add(S, 'pass', `${p}:可变文件 TTL ${fmtTTL(ttl)}`, cc.value)
    }
  }
  if (uncovered.length) add(S, 'info', `${uncovered.length} 个可变文件没有显式 Cache-Control`, `${uncovered.join(', ')} — 回退到 Cloudflare 默认值(安全,但每次都回源验证)`)
  if (!conflicts) add(S, 'pass', '命中规则之间没有重复的响应头', '结果不依赖 Cloudflare 的规则优先级')
}

// ── Permissions-Policy ───────────────────────────────────────
function parsePermissionsPolicy(value) {
  const features = new Map()
  const errors = []
  for (const part of value.split(',')) {
    const t = part.trim()
    if (!t) continue
    const m = t.match(/^([a-z0-9-]+)\s*=\s*(.*)$/)
    if (!m) { errors.push(`无法解析 "${t}"`); continue }
    const allow = m[2].trim()
    if (allow === '*') { features.set(m[1], ['*']); continue }
    if (allow === '()') { features.set(m[1], []); continue }
    if (!allow.startsWith('(') || !allow.endsWith(')')) { errors.push(`${m[1]} 的允许列表应写成 (...)`); continue }
    const list = allow.slice(1, -1).split(/\s+/).filter(Boolean)
    const bad = list.filter((x) => x !== 'self' && x !== 'src' && !/^"(https?:)?\/\/[^"]+"$/.test(x))
    if (bad.length) errors.push(`${m[1]} 含无效来源 ${bad.join(' ')}`)
    features.set(m[1], list)
  }
  return { features, errors }
}

// ── CSP ──────────────────────────────────────────────────────
const CSP_DIRECTIVES = new Set([
  'default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr',
  'img-src', 'font-src', 'connect-src', 'media-src', 'object-src', 'prefetch-src', 'child-src', 'frame-src', 'worker-src',
  'manifest-src', 'frame-ancestors', 'form-action', 'base-uri', 'sandbox', 'upgrade-insecure-requests', 'report-uri',
  'report-to', 'trusted-types', 'require-trusted-types-for', 'navigate-to', 'fenced-frame-src', 'block-all-mixed-content',
])
const CSP_KEYWORDS = new Set([
  "'none'", "'self'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'",
  "'report-sample'", "'unsafe-allow-redirects'",
])
const SCHEME_SRC_RE = /^[a-z][a-z0-9+.-]*:$/
const HOST_SRC_RE = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|\*\.[A-Za-z0-9.-]+|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/\S*)?$/
const NONCE_SRC_RE = /^'(?:nonce|sha256|sha384|sha512)-[A-Za-z0-9+/=_-]+'$/

function parseCsp(value) {
  const directives = new Map()
  const errors = []
  for (const part of value.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (!tokens.length) continue
    const name = tokens[0].toLowerCase()
    if (!CSP_DIRECTIVES.has(name)) errors.push(`未知指令 ${tokens[0]}`)
    if (directives.has(name)) errors.push(`指令 ${name} 重复(浏览器只认第一条)`)
    else directives.set(name, tokens.slice(1).map((t) => (t.startsWith("'") ? t.toLowerCase() : t)))
  }
  // 指令的生效值:自身 → default-src → 无
  const eff = (name) => directives.get(name) ?? directives.get('default-src') ?? null
  return { directives, errors, eff }
}

const isCspToken = (t) => CSP_KEYWORDS.has(t) || NONCE_SRC_RE.test(t) || SCHEME_SRC_RE.test(t) || HOST_SRC_RE.test(t)
const hostOf = (src) => src.match(HOST_SRC_RE)?.[2]?.replace(/^\*\./, '') ?? null

// 解析 host-source:区分通配符与裸主机。CSP 语义下只有 *.example.com 覆盖子域,
// 裸主机 example.com 只能精确匹配 example.com(不得用 endsWith('.example.com') 过宽匹配)。
function parseHostSource(src) {
  if (src === '*') return { scheme: null, spec: '*', wildcard: true, host: '*' }
  const m = src.match(HOST_SRC_RE)
  if (!m) return null
  const spec = m[2].toLowerCase()
  const wildcard = spec === '*' || spec.startsWith('*.')
  const host = spec === '*' ? '*' : spec.replace(/^\*\./, '')
  return { scheme: m[1] ? m[1].toLowerCase() : null, spec, wildcard, host }
}

// 单个来源是否放行某个 origin(忽略端口与路径)
function cspAllows(src, { scheme, host }) {
  if (src === '*') return true
  if (SCHEME_SRC_RE.test(src)) return src === `${scheme}:`
  const p = parseHostSource(src)
  if (!p) return false
  if (p.scheme && p.scheme !== scheme) return false
  if (p.host === '*') return true
  const h = host.toLowerCase()
  // 通配符 *.example.com 匹配任意子域(不含裸域 example.com);裸主机只做精确匹配
  if (p.spec.startsWith('*.')) return h.endsWith(p.spec.slice(1))
  return h === p.host
}

// 模板主机族(如 rt${i}.map.gtimg.com → rt*.map.gtimg.com)是否被某条 CSP 来源整体覆盖:
// 只有通配符来源(或 *)才覆盖整个主机族;裸主机或单个具体主机只能枚举覆盖部分成员。
function cspSourceCoversTemplate(src, templateHost, scheme = 'https') {
  if (src === '*') return true
  const p = parseHostSource(src)
  if (!p) return false
  if (p.scheme && p.scheme !== scheme) return false
  if (p.host === '*') return true
  if (!p.wildcard) return false
  const suffix = templateHost.slice(templateHost.lastIndexOf('*') + 1).toLowerCase()
  return suffix.endsWith(`.${p.host}`)
}

function checkCsp(value, origins) {
  const S = 'CSP'
  const csp = parseCsp(value)
  for (const e of csp.errors) add(S, 'fail', 'CSP 指令错误', e)
  if (!csp.directives.size) { add(S, 'fail', 'CSP 为空', ''); return csp }

  for (const [name, sources] of csp.directives) {
    for (const tok of sources) if (!isCspToken(tok)) add(S, 'fail', `${name} 含无效来源`, tok)
    if (sources.includes("'none'") && sources.length > 1) add(S, 'fail', `${name} 里 'none' 与其他来源并存`, '浏览器会忽略 none')
  }
  for (const name of ['default-src', 'object-src', 'base-uri', 'frame-ancestors']) {
    if (!csp.directives.has(name)) add(S, 'fail', `缺少 ${name} 指令`, '这四条没有回退链,不写就等于没限制')
  }
  const script = csp.eff('script-src')
  if (!script) {
    add(S, 'fail', '没有 script-src,default-src 也不存在', '')
  } else {
    const loose = script.filter((t) => ["'unsafe-inline'", "'unsafe-eval'", '*', 'data:', 'blob:', 'http:', 'https:'].includes(t))
    if (loose.length) add(S, 'fail', 'script-src 放行了动态代码或任意来源', loose.join(' '))
    else add(S, 'pass', 'script-src 只允许同源脚本', script.join(' '))
  }
  if (csp.directives.has('object-src') && csp.directives.get('object-src').join(' ') !== "'none'") add(S, 'fail', "object-src 应为 'none'", csp.directives.get('object-src').join(' '))
  const base = csp.directives.get('base-uri')
  if (base && !base.every((t) => t === "'self'" || t === "'none'")) add(S, 'fail', "base-uri 只应为 'self' 或 'none'", base.join(' '))
  if (csp.directives.get('default-src')?.includes('*')) add(S, 'fail', 'default-src 不应为 *', '')
  if (csp.eff('style-src')?.includes("'unsafe-inline'")) add(S, 'info', "style-src 含 'unsafe-inline'", 'MapLibre / deck.gl 会写内联样式;页面没有把用户内容当 HTML 插入,风险可控')
  if (csp.directives.has('upgrade-insecure-requests')) add(S, 'pass', '已启用 upgrade-insecure-requests', '')

  // 与源码交叉核对:src/ 里出现的每个第三方源,对应指令都必须放行
  for (const o of origins.values()) {
    const label = `${o.scheme}://${o.host}`
    const where = o.where.join(', ')
    if (o.directive === 'link') { add(S, 'info', `${label} 只作为跳转链接出现`, `不受 CSP 约束 · 引用处 ${where}`); continue }
    if (o.directive === 'non-browser') { add(S, 'info', `${label} 不经过浏览器`, `由 Worker 回源 / 构建期脚本发起,浏览器不直连,不受 CSP 约束 · 引用处 ${where}`); continue }
    const sources = csp.eff(o.directive) ?? []
    if (!o.template) {
      const hit = sources.find((s) => cspAllows(s, o))
      if (hit) add(S, 'pass', `${label} 已放行(${o.directive})`, `CSP 源 ${hit} · 引用处 ${where}`)
      else add(S, 'fail', `${label} 未被 ${o.directive} 放行`, `引用处 ${where}`)
      continue
    }
    // 模板主机族(如 rt${i}.map.gtimg.com):静态分析无法展开,只能看已列出哪些主机
    const hosts = sources.map(hostOf).filter(Boolean)
    const covering = sources.filter((s) => cspSourceCoversTemplate(s, o.host, o.scheme || 'https'))
    if (covering.length) {
      add(S, 'pass', `${label} 已放行(${o.directive})`, `CSP 源 ${covering.join(' ')} · 引用处 ${where}`)
      continue
    }
    const members = hosts.filter((h) => new RegExp(`^${o.host.split('*').map(escapeRe).join('[^.]*')}$`, 'i').test(h))
    if (!members.length) add(S, 'fail', `${label} 未被 ${o.directive} 放行`, `引用处 ${where}`)
    else add(S, 'warn', `${label} 是模板主机族,CSP 只枚举了 ${members.length} 个主机`, `${members.join(' ')} — 确认覆盖模板展开后的全部主机(${where})`)
  }
  for (const r of RUNTIME_ORIGINS) {
    const hit = (csp.eff(r.directive) ?? []).find((s) => cspAllows(s, r))
    if (hit) add(S, 'pass', `${r.scheme}://${r.host} 已放行(${r.directive})`, `CSP 源 ${hit} · ${r.why}`)
    else add(S, 'fail', `${r.scheme}://${r.host} 未被 ${r.directive} 放行`, r.why)
  }
  return csp
}

// ── 源码扫描 ─────────────────────────────────────────────────
// 去掉注释,避免把注释里的文档链接当成运行时来源
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(?<!:)\/\/.*$/, ''))
    .join('\n')
}

const srcFiles = () => walk(join(ROOT, 'src')).filter((f) => /\.[jt]sx?$/.test(f))

// XML 命名空间标识符(如 <svg xmlns="http://www.w3.org/2000/svg">)不是网络请求
const NON_NETWORK_HOSTS = new Set(['www.w3.org', 'w3.org'])

// src/content/sources.js 是声明式的数据源登记表:里面的 url 记录的是"谁在发这个请求",
// 不是浏览器一定会去连的地址。按 via 区分,才不会把 Worker / 构建期端点当成浏览器外联:
//   via: 'direct' / 'worker' → 浏览器发起,受 connect-src 约束
//   via: 'upstream' / 'build' / 'snapshot' → Worker 回源 / 构建期脚本 / 同源快照,浏览器不直连
//   登记表顶层的 url: 是来源站点主页,由 content/links.js 渲染成 <a href target="_blank">,属于跳转链接
const REGISTRY_FILES = new Set(['src/content/sources.js'])
const NON_BROWSER_VIA = new Set(['upstream', 'build', 'snapshot'])

// 返回 Map("scheme://host" → { scheme, host, template, directive, where })
// directive 按所在行的写法推断:src= / src: 视为图片,href= 视为跳转(不受 CSP 约束),其余视为数据请求
function scanOrigins() {
  const found = new Map()
  const re = /\b(?:https?|wss?):\/\/([^\s"'`)<>\\]+)/g
  for (const file of srcFiles()) {
    const code = stripComments(readFileSync(file, 'utf8'))
    const rel = relative(ROOT, file)
    for (const m of code.matchAll(re)) {
      const scheme = m[0].slice(0, m[0].indexOf(':')).toLowerCase()
      const authority = m[1].split(/[/?#]/)[0]
      if (!authority || authority.includes('@')) continue
      const host = authority.replace(/\$\{[^}]*\}/g, '*').replace(/\{[^}]*\}/g, '*').toLowerCase()
      if (NON_NETWORK_HOSTS.has(host)) continue
      const lineStart = code.lastIndexOf('\n', m.index) + 1
      const lineEnd = code.indexOf('\n', m.index)
      const line = code.slice(lineStart, lineEnd < 0 ? undefined : lineEnd)
      let directive = 'connect-src'
      // JSX 常写成 src={`https://…`} / href={`https://…`},等号后先有 { 再有引号
      if (/\bsrc\s*[:=]\s*\{?\s*['"`]/.test(line)) directive = 'img-src'
      else if (/\bhref\s*[:=]\s*\{?\s*['"`]/.test(line)) directive = 'link'
      else if (REGISTRY_FILES.has(rel)) {
        const via = line.match(/\bvia\s*:\s*'([a-z-]+)'/)?.[1]
        if (!via) directive = 'link'
        else if (NON_BROWSER_VIA.has(via)) directive = 'non-browser'
      }
      const key = `${scheme}://${host}`
      const prev = found.get(key)
      const where = prev?.where ?? []
      if (!where.includes(rel)) where.push(rel)
      // 同一 origin 多种用法时,按最严格的那个核对(图片 > 数据请求 > 跳转链接)
      const rank = { 'non-browser': 0, link: 0, 'connect-src': 1, 'img-src': 2 }
      const merged = rank[directive] > (prev ? rank[prev.directive] : -1) ? directive : prev.directive
      found.set(key, { scheme, host, template: host.includes('*'), directive: merged, where })
    }
  }
  return found
}

function scanFeatureUsage() {
  const used = new Map()
  for (const file of srcFiles()) {
    const code = stripComments(readFileSync(file, 'utf8'))
    const rel = relative(ROOT, file)
    for (const [feature, re] of Object.entries(FEATURE_APIS)) {
      if (!re.test(code)) continue
      const where = used.get(feature) ?? []
      if (!where.includes(rel)) where.push(rel)
      used.set(feature, where)
    }
  }
  return used
}

// ── 安全头 ───────────────────────────────────────────────────
function checkHeadersSyntax({ rules, errors }) {
  const S = '安全头'
  for (const e of errors) add(S, 'fail', '_headers 语法错误', e)
  if (!errors.length) {
    const n = rules.reduce((sum, r) => sum + r.headers.length, 0)
    add(S, 'pass', '_headers 语法合法', `${rules.length} 条路径规则,${n} 个响应头`)
  }
  if (!rules.some((r) => r.path === '/*')) add(S, 'fail', '缺少 /* 兜底规则', '安全头需要覆盖所有响应')
  for (const r of rules) {
    if (r.path.includes(':')) add(S, 'warn', `规则 ${r.path} 含命名占位符`, '本脚本只识别 * 通配,不会验证这条规则')
  }
}

function checkSecurityHeaders(eff) {
  const S = '安全头'
  const need = (name) => {
    const h = eff.map.get(name)
    if (!h) add(S, 'fail', `缺少 ${name}`, '应定义在 /* 规则下')
    return h
  }

  const hsts = need('strict-transport-security')
  if (hsts) {
    const m = hsts.value.match(/max-age\s*=\s*"?(\d+)"?/i)
    const age = m ? Number(m[1]) : -1
    if (age < 15552000) add(S, 'fail', 'HSTS max-age 缺失或短于 180 天', hsts.value)
    else add(S, 'pass', 'HSTS 已启用', hsts.value)
    if (/\bpreload\b/i.test(hsts.value)) add(S, 'warn', 'HSTS preload 作用于整个主域', '确认主域下所有子域都已强制 HTTPS 再保留')
  }

  const xcto = need('x-content-type-options')
  if (xcto) {
    if (xcto.value.toLowerCase() === 'nosniff') add(S, 'pass', 'X-Content-Type-Options: nosniff', '')
    else add(S, 'fail', 'X-Content-Type-Options 应为 nosniff', xcto.value)
  }

  const xfo = need('x-frame-options')
  if (xfo) {
    const v = xfo.value.toUpperCase()
    if (v === 'DENY' || v === 'SAMEORIGIN') add(S, 'pass', `X-Frame-Options: ${v}`, '')
    else add(S, 'fail', 'X-Frame-Options 应为 DENY 或 SAMEORIGIN', xfo.value)
  }

  const ref = need('referrer-policy')
  if (ref) {
    const safe = ['no-referrer', 'same-origin', 'strict-origin', 'strict-origin-when-cross-origin']
    if (safe.includes(ref.value.toLowerCase())) add(S, 'pass', 'Referrer-Policy 安全', ref.value)
    else add(S, 'fail', 'Referrer-Policy 会泄漏完整 URL 或降级到 HTTP', ref.value)
  }

  const pp = need('permissions-policy')
  if (pp) {
    const { features, errors } = parsePermissionsPolicy(pp.value)
    if (errors.length) add(S, 'fail', 'Permissions-Policy 语法错误', errors.join(';'))
    else add(S, 'pass', 'Permissions-Policy 语法合法', `${features.size} 个特性`)
    for (const [feature, where] of scanFeatureUsage()) {
      const allow = features.get(feature)
      if (allow && allow.length === 0) add(S, 'fail', `代码使用了 ${feature},但策略禁止`, `${where.join(', ')} — 策略为 ${feature}=()`)
      else if (allow) add(S, 'info', `代码使用 ${feature},策略允许 ${allow.join(' ')}`, where.join(', '))
      else add(S, 'info', `代码使用 ${feature},策略未声明(默认允许)`, where.join(', '))
    }
  }

  const coop = eff.map.get('cross-origin-opener-policy')
  if (!coop) add(S, 'warn', '缺少 Cross-Origin-Opener-Policy', '建议 same-origin,隔离顶层窗口')
  else if (coop.value.toLowerCase() === 'same-origin') add(S, 'pass', 'Cross-Origin-Opener-Policy: same-origin', '')
  else add(S, 'warn', 'Cross-Origin-Opener-Policy 不是 same-origin', coop.value)

  const xxp = eff.map.get('x-xss-protection')
  if (!xxp) add(S, 'info', '未设置 X-XSS-Protection', '现代浏览器已忽略;显式设为 0 可关闭旧版审计器')
  else if (xxp.value.trim() === '0') add(S, 'pass', 'X-XSS-Protection: 0', '旧版审计器已关闭')
  else add(S, 'warn', 'X-XSS-Protection 启用了旧版审计器', '建议设为 0,改由 CSP 防护')
}

// ── HTML 解析 ────────────────────────────────────────────────
function parseAttrs(s) {
  const out = {}
  for (const m of s.matchAll(/([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? ''
  }
  return out
}

function parseHtml(html) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map((m) => ({ attrs: parseAttrs(m[1]), code: m[2] }))
  const links = [...html.matchAll(/<link\b([^>]*)>/gi)].map((m) => ({ attrs: parseAttrs(m[1]) }))
  const metas = [...html.matchAll(/<meta\b([^>]*)>/gi)].map((m) => parseAttrs(m[1]))
  const htmlTag = html.match(/<html\b([^>]*)>/i)
  const text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return {
    scripts,
    links,
    metas,
    lang: htmlTag ? parseAttrs(htmlTag[1]).lang ?? '' : '',
    title: html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '',
    h1Count: (html.match(/<h1\b/gi) || []).length,
    text,
  }
}

function collectResources(html, doc) {
  const list = []
  for (const s of doc.scripts) {
    const { src, type = '', defer, async } = s.attrs
    if (src) {
      const kind = type === 'module' ? 'js' : defer !== undefined || async !== undefined ? 'js-defer' : 'js-blocking'
      list.push({ kind, url: src })
    } else if (s.code.trim()) {
      list.push({ kind: 'inline-script', type: type.toLowerCase(), url: '' })
    }
  }
  for (const l of doc.links) {
    const rel = (l.attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean)
    const href = l.attrs.href || ''
    if (rel.includes('stylesheet')) list.push({ kind: 'css', url: href })
    else if (rel.includes('modulepreload')) list.push({ kind: 'js-preload', url: href })
    else if (rel.includes('preload')) list.push({ kind: `preload:${(l.attrs.as || '').toLowerCase()}`, url: href })
    else if (rel.includes('preconnect')) list.push({ kind: 'preconnect', url: href, crossorigin: l.attrs.crossorigin !== undefined })
  }
  for (const m of html.matchAll(/<img\b([^>]*)>/gi)) {
    const { src = '' } = parseAttrs(m[1])
    if (src) list.push({ kind: 'img', url: src })
  }
  return list
}

function sizes(file) {
  const buf = readFileSync(file)
  return {
    raw: buf.length,
    gzip: gzipSync(buf, { level: 9 }).length,
    brotli: brotliCompressSync(buf, { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 } }).length,
  }
}

// ── 首屏资源 ─────────────────────────────────────────────────
const JS_KINDS = ['js', 'js-defer', 'js-preload', 'worker']

function checkBlocking(doc, label) {
  const S = '首屏资源'
  const blocking = doc.scripts.filter((s) => s.attrs.src && s.attrs.type !== 'module' && s.attrs.defer === undefined && s.attrs.async === undefined)
  if (blocking.length) add(S, 'fail', `${label}:有同步阻塞脚本`, blocking.map((s) => s.attrs.src).join(', '))
  else add(S, 'pass', `${label}:没有同步阻塞脚本`, '脚本都是 type=module(默认延迟执行)')
  const inline = doc.scripts.filter((s) => !s.attrs.src && s.code.trim() && !/^application\/(ld\+json|json)$/.test((s.attrs.type || '').toLowerCase()))
  if (inline.length) add(S, 'fail', `${label}:有可执行的内联脚本`, "script-src 'self' 会拦截它,需要外置或加 nonce / hash")
}

function checkPreconnect(doc, origins) {
  const S = '首屏资源'
  const list = doc.links.filter((l) => (l.attrs.rel || '').toLowerCase() === 'preconnect' && l.attrs.href)
  if (!list.length) {
    add(S, 'warn', 'index.html 没有 preconnect', '首屏第一个业务请求(台风数据)要自己付 DNS + TLS 的时间')
    return
  }
  const hosts = list.map((l) => { try { return new URL(l.attrs.href).host } catch { return '' } }).filter(Boolean)
  const referenced = (host) => [...origins.values()].some((o) => {
    if (o.template) return new RegExp(`^${o.host.split('*').map(escapeRe).join('[^.]*')}$`, 'i').test(host)
    return o.host === host || o.host.endsWith(`.${host}`)
  })
  const unused = hosts.filter((h) => !referenced(h))
  if (unused.length) add(S, 'warn', 'preconnect 的 origin 在 src/ 里没有引用', unused.join(', '))
  else add(S, 'pass', `preconnect 的 ${hosts.length} 个 origin 都在 src/ 里被引用`, hosts.join(', '))
  const noCors = list.filter((l) => l.attrs.crossorigin === undefined).map((l) => l.attrs.href)
  if (noCors.length) add(S, 'info', `${noCors.length} 个 preconnect 没有 crossorigin 属性`, `${noCors.join(', ')} — fetch() 等 CORS 请求不会复用这种连接,是否要加取决于实际请求的凭据模式`)
}

function analyzeFirstScreen(dist, html, doc, origins, csp) {
  const S = '首屏资源'
  const indexFile = join(dist, 'index.html')
  const resources = collectResources(html, doc)
  for (const r of resources) {
    if (!r.url || /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(r.url)) continue
    try { r.path = decodeURIComponent(new URL(r.url, 'https://local.invalid').pathname) } catch { continue }
    const file = join(dist, r.path)
    if (existsSync(file)) { r.file = file; r.size = sizes(file) }
  }

  // MapLibre 的 worker 不在 index.html 里,而是运行时由入口 JS 加载;按文件名含 worker 的字符串引用把它找出来
  const seen = new Set(resources.map((r) => r.path).filter(Boolean))
  for (const r of resources.filter((x) => x.kind === 'js' && x.file)) {
    const code = readFileSync(r.file, 'utf8')
    for (const m of code.matchAll(/["'`]([^"'`\s]*worker[^"'`\s]*\.(?:mjs|js))["'`]/gi)) {
      const name = m[1]
      const file = (name.startsWith('/') ? [join(dist, name)] : [join(dist, name), join(dist, 'assets', name.split('/').pop())]).find((f) => existsSync(f))
      if (!file) continue
      const p = toUrlPath(dist, file)
      if (seen.has(p)) continue
      seen.add(p)
      resources.push({ kind: 'worker', url: p, path: p, file, size: sizes(file) })
    }
  }

  for (const r of resources.filter((x) => x.path && !x.file && [...JS_KINDS, 'css', 'img'].includes(x.kind))) {
    add(S, 'fail', 'index.html 引用的资源不在产物里', r.url)
  }
  const thirdParty = resources.filter((x) => !x.path && [...JS_KINDS, 'css', 'img'].includes(x.kind))
  if (thirdParty.length) add(S, 'warn', '首屏引用了第三方脚本或样式', thirdParty.map((r) => r.url).join(', '))

  const sum = (kinds, key) => resources.filter((r) => r.size && kinds.includes(r.kind)).reduce((n, r) => n + r.size[key], 0)
  const htmlSize = sizes(indexFile)
  const js = { raw: sum(JS_KINDS, 'raw'), gzip: sum(JS_KINDS, 'gzip'), brotli: sum(JS_KINDS, 'brotli') }
  const css = { raw: sum(['css'], 'raw'), gzip: sum(['css'], 'gzip'), brotli: sum(['css'], 'brotli') }
  const requests = 1 + resources.filter((r) => r.size && [...JS_KINDS, 'css', 'img'].includes(r.kind)).length
  metrics.firstScreen = {
    html: htmlSize,
    js,
    css,
    requests,
    resources: resources.filter((r) => r.size).map((r) => ({ kind: r.kind, url: r.path, ...r.size })),
  }

  const parts = resources.filter((r) => r.size && JS_KINDS.includes(r.kind)).map((r) => `${r.kind} ${fmtKB(r.size.gzip)}`)
  // 首屏体积硬门禁直接复用 tests/first-screen-budget.mjs 的 measureFirstScreen,
  // 保证与正式门禁脚本的测量口径(入口 + modulepreload)和基线完全一致,不另算一套。
  const official = measureFirstScreen(dist)
  const gzipKB = official ? official.gzipKB : js.gzip / 1024
  const rawKB = official ? official.rawKB : js.raw / 1024
  const warnKB = BUDGET.jsGzipWarn / 1024
  const jsLevel = gzipKB > BASELINE_GZIP_KB ? 'fail' : gzipKB > warnKB ? 'warn' : 'pass'
  add(S, jsLevel, `首屏门禁 gzip ${gzipKB.toFixed(2)} KB(优化目标 ≤ ${warnKB.toFixed(1)} KB,硬门禁 ≤ ${BASELINE_GZIP_KB} KB,口径同 tests/first-screen-budget.mjs)`, parts.join(' + '))
  const rawOk = rawKB <= BASELINE_RAW_KB
  add(S, rawOk ? 'pass' : 'fail', `首屏门禁 raw ${rawKB.toFixed(2)} KB(硬门禁 ≤ ${BASELINE_RAW_KB} KB)`, rawOk ? '' : '与 tests/first-screen-budget.mjs 的 2026-12-14 基线一致,不得上调')
  if (resources.some((r) => r.kind === 'worker' && r.size)) add(S, 'info', 'worker 是运行时加载的,不出现在 index.html 里', '地图初始化时就会下载,已计入首屏 JS')
  add(S, css.gzip > BUDGET.cssGzipWarn ? 'warn' : 'pass', `首屏 CSS gzip ${fmtKB(css.gzip)}(建议 ≤ ${fmtKB(BUDGET.cssGzipWarn)})`, '')
  add(S, htmlSize.gzip > BUDGET.htmlGzipWarn ? 'warn' : 'pass', `HTML gzip ${fmtKB(htmlSize.gzip)}(建议 ≤ ${fmtKB(BUDGET.htmlGzipWarn)})`, '')
  add(S, requests > BUDGET.requestsWarn ? 'warn' : 'pass', `首屏静态请求 ${requests} 个(建议 ≤ ${BUDGET.requestsWarn})`, '')

  checkBlocking(doc, 'index.html')
  checkPreconnect(doc, origins)

  const remoteCss = resources.filter((r) => r.file && r.kind === 'css' && /url\(\s*['"]?(?:https?:)?\/\//i.test(readFileSync(r.file, 'utf8')))
  if (remoteCss.length) add(S, 'warn', '首屏 CSS 引用了远程资源', `${remoteCss.map((r) => r.path).join(', ')} — 会多一次跨域连接,应确认 CSP 的 img-src / font-src 是否放行`)

  // 打包产物与 CSP 的交叉核对
  if (!csp) return
  const code = resources.filter((r) => r.file && JS_KINDS.includes(r.kind)).map((r) => readFileSync(r.file, 'utf8')).join('\n')
  const evals = (code.match(/(?<![.\w$])eval\(/g) || []).length + (code.match(/new Function\(/g) || []).length
  if (evals) add(S, 'fail', `打包产物里有 ${evals} 处 eval() / new Function()`, "script-src 'self' 会拦截动态代码求值,需要改代码或放宽策略")
  else add(S, 'pass', '打包产物没有 eval() / new Function()', "script-src 'self' 不会拦截")
  if (/\bnew Worker\(/.test(code)) {
    const ws = csp.eff('worker-src') ?? []
    const need = ["'self'"]
    if (/createObjectURL\(/.test(code)) need.push('blob:')
    const lacking = need.filter((t) => !ws.includes(t))
    if (lacking.length) add(S, 'fail', '产物会创建 Worker,但 worker-src 没有放行', lacking.join(' '))
    else add(S, 'pass', 'worker-src 与产物创建 Worker 的方式一致', ws.join(' '))
  }
}

function analyzeSourceFirstScreen(doc, origins) {
  const S = '首屏资源'
  add(S, 'skip', '没有 dist/,产物级首屏检查未执行', '运行 npx vite build 后重跑,才能得到 JS / CSS 体积与阻塞情况')
  const pkgs = new Map()
  let dynamic = 0
  for (const f of srcFiles()) {
    const code = stripComments(readFileSync(f, 'utf8'))
    dynamic += (code.match(/\bimport\s*\(/g) || []).length
    for (const m of code.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      const spec = m[1]
      if (spec.startsWith('.') || spec.startsWith('/') || /[?&]url\b/.test(spec) || /\.(css|scss|sass|less)$/.test(spec)) continue
      const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      pkgs.set(pkg, (pkgs.get(pkg) || 0) + 1)
    }
  }
  const names = [...pkgs.keys()].sort().join(', ')
  if (dynamic === 0) add(S, 'warn', 'src/ 里没有任何动态 import()', `这些第三方包全部同步导入,都会进入首屏入口 chunk:${names}`)
  else add(S, 'pass', `src/ 里有 ${dynamic} 处动态 import()`, names)

  const cssFiles = walk(join(ROOT, 'src')).filter((f) => /\.css$/.test(f))
  const withImport = cssFiles.filter((f) => /@import/.test(readFileSync(f, 'utf8')))
  if (withImport.length) add(S, 'warn', 'CSS 里有 @import', `${withImport.map((f) => relative(ROOT, f)).join(', ')} — 会串行阻塞渲染`)
  else add(S, 'pass', 'CSS 没有 @import', '系统字体栈,没有 webfont 阻塞')
  const remoteCss = cssFiles.filter((f) => /url\(\s*['"]?(?:https?:)?\/\//i.test(readFileSync(f, 'utf8')))
  if (remoteCss.length) add(S, 'warn', 'CSS 引用了远程资源', remoteCss.map((f) => relative(ROOT, f)).join(', '))

  checkBlocking(doc, 'index.html')
  checkPreconnect(doc, origins)
}

// ── CSP 主机匹配自测(--self-test)──────────────────────────────
// 固定几条容易写错的语义,防止以后又把裸主机改成子域通配匹配。
function runSelfTest() {
  const origin = (scheme, host) => ({ scheme, host })
  const allowCases = [
    ['裸主机精确匹配', 'https://t.plnspttrs.net', origin('https', 't.plnspttrs.net'), true],
    ['裸主机不得匹配子域', 'https://t.plnspttrs.net', origin('https', 'a.t.plnspttrs.net'), false],
    ['裸主机不得匹配父域', 'https://t.plnspttrs.net', origin('https', 'plnspttrs.net'), false],
    ['相似后缀不得误匹配', 'https://example.com', origin('https', 'evil-example.com'), false],
    ['通配符匹配子域', 'https://*.plnspttrs.net', origin('https', 't.plnspttrs.net'), true],
    ['通配符匹配多级子域', 'https://*.plnspttrs.net', origin('https', 'a.b.plnspttrs.net'), true],
    ['通配符不匹配裸域', 'https://*.plnspttrs.net', origin('https', 'plnspttrs.net'), false],
    ['通配符不匹配相似后缀', 'https://*.plnspttrs.net', origin('https', 'evilplnspttrs.net'), false],
    ['协议必须一致', 'https://t.plnspttrs.net', origin('http', 't.plnspttrs.net'), false],
    ['scheme 通配源', 'https:', origin('https', 'anything.example'), true],
    ['全局 * 放行', '*', origin('https', 'anything.example'), true],
  ]
  const templateCases = [
    ['通配符覆盖模板主机族', 'https://*.map.gtimg.com', 'rt*.map.gtimg.com', true],
    ['上级通配符覆盖模板主机族', 'https://*.gtimg.com', 'rt*.map.gtimg.com', true],
    ['裸域不覆盖模板主机族', 'https://map.gtimg.com', 'rt*.map.gtimg.com', false],
    ['单个主机不覆盖整个模板族', 'https://rt0.map.gtimg.com', 'rt*.map.gtimg.com', false],
    ['无关通配符不覆盖', 'https://*.example.com', 'rt*.map.gtimg.com', false],
    ['协议不符不覆盖模板主机族', 'wss://*.map.gtimg.com', 'rt*.map.gtimg.com', false],
    ['全局 * 覆盖模板主机族', '*', 'rt*.map.gtimg.com', true],
  ]
  let failed = 0
  for (const [name, src, org, want] of allowCases) {
    const got = cspAllows(src, org)
    const ok = got === want
    if (!ok) failed++
    console.log(`${ok ? '✓' : '✗'} ${name}: ${src} vs ${org.scheme}://${org.host} → ${got}(期望 ${want})`)
  }
  for (const [name, src, host, want] of templateCases) {
    const got = cspSourceCoversTemplate(src, host, 'https')
    const ok = got === want
    if (!ok) failed++
    console.log(`${ok ? '✓' : '✗'} ${name}: ${src} vs ${host} → ${got}(期望 ${want})`)
  }
  const runtimeOk = RUNTIME_ORIGINS.some((r) => r.host === 't.plnspttrs.net' && r.directive === 'img-src')
  if (!runtimeOk) failed++
  console.log(`${runtimeOk ? '✓' : '✗'} RUNTIME_ORIGINS 登记真实照片主机 t.plnspttrs.net`)
  console.log(`\n自测:${allowCases.length + templateCases.length + 1 - failed} 通过,${failed} 失败`)
  process.exitCode = failed ? 1 : 0
}

// ── 可抓取性 ─────────────────────────────────────────────────
function checkCrawlability(doc, baseDir) {
  const S = '可抓取性'
  const meta = (name) => doc.metas.find((m) => (m.name || '').toLowerCase() === name)?.content?.trim() ?? ''
  const rel = (name) => doc.links.find((l) => (l.attrs.rel || '').toLowerCase().split(/\s+/).includes(name))?.attrs.href ?? ''

  const charset = doc.metas.find((m) => m.charset)
  if (charset) add(S, 'pass', '已声明 charset', charset.charset)
  else add(S, 'fail', '缺少 <meta charset>', '')

  const viewport = meta('viewport')
  if (viewport) add(S, 'pass', '已声明 viewport', viewport)
  else add(S, 'fail', '缺少 viewport', '移动端会按桌面宽度渲染')

  if (doc.lang) add(S, 'pass', '已声明 lang', doc.lang)
  else add(S, 'warn', '<html> 缺少 lang', '影响读屏器与搜索引擎的语言判断')

  if (doc.title) add(S, 'pass', 'title 存在', doc.title)
  else add(S, 'fail', '缺少 <title>', '')

  const desc = meta('description')
  if (desc) add(S, 'pass', 'meta description 存在', `${desc.length} 字`)
  else add(S, 'warn', '缺少 meta description', '搜索引擎会自行截取正文')

  const canonical = rel('canonical')
  if (!canonical) add(S, 'warn', '缺少 canonical', '')
  else if (/^https:\/\//.test(canonical)) add(S, 'pass', 'canonical 是绝对地址', canonical)
  else add(S, 'warn', 'canonical 建议用绝对地址', canonical)

  if (doc.h1Count) add(S, 'pass', `静态 HTML 里有 ${doc.h1Count} 个 <h1>`, '')
  else add(S, 'warn', '静态 HTML 里没有 <h1>', '标题由 React 运行时渲染,不执行 JS 的爬虫读不到')

  if (doc.text.length >= 200) add(S, 'pass', `静态正文 ${doc.text.length} 字`, '')
  else add(S, 'warn', `不执行 JS 时正文只有 ${doc.text.length} 字`, '内容全部由 JS 渲染;社交预览和不执行 JS 的爬虫只能读到 title / description,要做完整索引需要预渲染')

  for (const f of ['robots.txt', 'sitemap.xml']) {
    if (existsSync(join(baseDir, f))) add(S, 'pass', `${f} 存在`, '内容检查见 scripts/seo-smoke.mjs')
    else add(S, f === 'robots.txt' ? 'warn' : 'info', `${f} 不存在`, '内容检查见 scripts/seo-smoke.mjs')
  }
}

// ── 输出 ─────────────────────────────────────────────────────
function printText(opts, mode, summary) {
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
  const paint = (level, s) => (useColor ? `${COLOR[level]}${s}\x1b[0m` : s)
  console.log('GeoPulse 首屏 / 响应头 / 可抓取性 验收报告')
  console.log(`模式  ${mode === 'dist' ? `产物 ${relative(ROOT, opts.dist) || '.'}` : '源码(未找到 dist/)'}`)
  console.log(`文件  ${relative(ROOT, opts.headers)}`)
  for (const section of [...new Set(results.map((r) => r.section))]) {
    console.log(`\n── ${section} ──`)
    if (section === '首屏资源' && metrics.firstScreen) {
      console.log(`    ${'类型'.padEnd(10)} ${'路径'.padEnd(44)} ${'原始'.padStart(10)} ${'gzip'.padStart(10)} ${'brotli'.padStart(10)}`)
      for (const r of metrics.firstScreen.resources) {
        console.log(`    ${r.kind.padEnd(10)} ${r.url.padEnd(44)} ${fmtKB(r.raw).padStart(10)} ${fmtKB(r.gzip).padStart(10)} ${fmtKB(r.brotli).padStart(10)}`)
      }
    }
    for (const r of results.filter((x) => x.section === section)) {
      console.log(`${paint(r.level, ICON[r.level])} ${r.title}`)
      if (r.detail) for (const line of r.detail.split('\n')) console.log(`    ${line}`)
    }
  }
  console.log(`\n合计  ✓ ${summary.pass}  ⚠ ${summary.warn}  ✗ ${summary.fail}  · ${summary.info}  – ${summary.skip}`)
  console.log(summary.fail ? '结论  未通过(存在 FAIL)' : '结论  通过')
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) { console.log(USAGE); return }
  if (opts.selfTest) { runSelfTest(); return }

  const hasDist = existsSync(opts.dist)
  const mode = hasDist ? 'dist' : 'source'
  const origins = scanOrigins()

  // 1) _headers:语法、安全头、CSP
  let rules = []
  let csp = null
  if (!existsSync(opts.headers)) {
    add('安全头', 'fail', '找不到 _headers 文件', opts.headers)
  } else {
    const parsed = parseHeaders(readFileSync(opts.headers, 'utf8'))
    rules = parsed.rules
    checkHeadersSyntax(parsed)
    const root = effectiveHeaders(rules, '/')
    checkSecurityHeaders(root)
    const cspHeader = root.map.get('content-security-policy')
    const reportOnly = root.map.get('content-security-policy-report-only')
    if (cspHeader) {
      csp = checkCsp(cspHeader.value, origins)
    } else if (reportOnly) {
      add('CSP', 'warn', 'CSP 处于仅报告模式(Content-Security-Policy-Report-Only)', '违规只写进浏览器控制台,不会被拦截;确认无误后把响应头名改回 Content-Security-Policy')
      csp = checkCsp(reportOnly.value, origins)
    } else {
      add('CSP', 'fail', '缺少 Content-Security-Policy', '应定义在 /* 规则下')
    }
  }

  // 2) 缓存:有产物就逐个文件核对,否则用 public/ 里的真实文件加几个代表性路径
  const paths = new Set(['/'])
  if (hasDist) {
    for (const f of walk(opts.dist)) { const p = toUrlPath(opts.dist, f); if (p !== '/_headers') paths.add(p) }
  } else {
    paths.add('/index.html')
    paths.add('/assets/index-AAAAAAAA.js')
    const pub = join(ROOT, 'public')
    for (const f of walk(pub)) { const p = toUrlPath(pub, f); if (p !== '/_headers') paths.add(p) }
  }
  checkCache(rules, [...paths].sort())

  // 3) 首屏资源 + 4) 可抓取性
  const indexFile = hasDist ? join(opts.dist, 'index.html') : join(ROOT, 'index.html')
  if (!existsSync(indexFile)) {
    add('首屏资源', 'fail', '找不到 index.html', indexFile)
  } else {
    const html = readFileSync(indexFile, 'utf8')
    const doc = parseHtml(html)
    if (hasDist) analyzeFirstScreen(opts.dist, html, doc, origins, csp)
    else analyzeSourceFirstScreen(doc, origins)
    checkCrawlability(doc, hasDist ? opts.dist : join(ROOT, 'public'))
  }

  const count = (level) => results.filter((r) => r.level === level).length
  const summary = { pass: count('pass'), warn: count('warn'), fail: count('fail'), info: count('info'), skip: count('skip') }
  if (opts.json) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), mode, dist: opts.dist, headers: opts.headers, summary, checks: results, metrics }, null, 2))
  } else {
    printText(opts, mode, summary)
  }
  process.exitCode = summary.fail ? 1 : 0
}

main()

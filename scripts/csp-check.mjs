// CSP 验收脚本：校验 public/_headers 的 CSP 是否守住红线，并在 --live 时核对线上实际情况。
//
// 用法:
//   node scripts/csp-check.mjs               离线校验(不联网,可在 CI / 本地随便跑)
//   node scripts/csp-check.mjs --live        额外拉线上响应头与 Worker /photo,断言合规且上游主机都在白名单
//   node scripts/csp-check.mjs --self-test   主机匹配语义自测(不读文件、不联网)
//
// 只做 GET,不改任何配置、不部署、不写文件;--live 会向线上发少量只读请求。
// 退出码:0 全部通过;1 有失败项(warn 不影响退出码)。
//
// 背景:Cloudflare 会在边缘注入两段脚本(Web Analytics beacon + Bot Management jsd 内联引导),
// 它们不属于仓库代码;飞机照片则来自 Worker /photo 返回的上游主机。三者都可能与 CSP 白名单脱节。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HEADERS_FILE = join(ROOT, 'public', '_headers')
const SITE = 'https://geopulse.guofeng.me/'
const API = 'https://geopulse-api.guofeng.me'
const LIVE = process.argv.includes('--live')
const TIMEOUT_MS = 15000

// /photo 抽样用的 hex(与 tests/csp-headers.test.js 的离线 fixture 同源)
const PHOTO_HEXES = ['780a3c', '4ca7b5', '40621d', '3c644a', '76ce41', '4cafd1']

const results = []
const add = (level, title, detail = '') => results.push({ level, title, detail })

// ── CSP 解析 ───────────────────────────────────────────────────
const parseCsp = (value) => {
  const directives = {}
  for (const part of (value || '').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/).filter(Boolean)
    if (name) directives[name.toLowerCase()] = sources
  }
  return directives
}

// CSP 主机匹配：精确主机,或 *.example.com(只覆盖子域,不覆盖裸域);协议也要一致
const allows = (list, host, scheme = 'https') =>
  (list || []).some((source) => {
    const m = /^(https|wss):\/\/(\*\.)?([a-zA-Z0-9.-]+)$/.exec(source)
    if (!m) return false
    if (m[1] !== scheme) return false
    const h = String(host).toLowerCase()
    const base = m[3].toLowerCase()
    return m[2] ? h.endsWith(`.${base}`) : h === base
  })

// ── 主机匹配自测(--self-test)────────────────────────────────────
if (process.argv.includes('--self-test')) {
  const cases = [
    ['裸主机精确匹配', ['https://t.plnspttrs.net'], 't.plnspttrs.net', 'https', true],
    ['裸主机不匹配子域', ['https://t.plnspttrs.net'], 'a.t.plnspttrs.net', 'https', false],
    ['裸主机不匹配相似后缀', ['https://example.com'], 'evil-example.com', 'https', false],
    ['通配符匹配子域', ['https://*.planespotters.net'], 't.planespotters.net', 'https', true],
    ['通配符不匹配裸域', ['https://*.planespotters.net'], 'planespotters.net', 'https', false],
    ['通配符不匹配相似后缀', ['https://*.example.com'], 'evilexample.com', 'https', false],
    ['协议不同不放行', ['https://t.plnspttrs.net'], 't.plnspttrs.net', 'wss', false],
  ]
  let failed = 0
  for (const [name, list, host, scheme, want] of cases) {
    const got = allows(list, host, scheme)
    const ok = got === want
    if (!ok) failed++
    console.log(`${ok ? '✓' : '✗'} ${name}: ${list[0]} vs ${scheme}://${host} → ${got}(期望 ${want})`)
  }
  console.log(`\n自测:${cases.length - failed} 通过,${failed} 失败`)
  process.exit(failed ? 1 : 0)
}

// ── 红线与收口指令 ─────────────────────────────────────────────
const BANNED_SCRIPT_SOURCES = ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", 'data:', 'blob:', '*', 'http:', 'https:']
const REQUIRED = {
  'default-src': ["'self'"],
  'frame-src': ["'none'"],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'frame-ancestors': ["'self'"],
  'form-action': ["'self'"],
}

const auditCsp = (label, csp) => {
  const directives = parseCsp(csp)
  const scriptSrc = directives['script-src'] || []
  let scriptClean = true
  for (const banned of BANNED_SCRIPT_SOURCES) {
    if (scriptSrc.includes(banned)) {
      scriptClean = false
      add('fail', `${label}:script-src 出现 ${banned}`, csp)
    }
  }
  if (scriptSrc.some((s) => s.startsWith("'nonce-"))) {
    scriptClean = false
    add('fail', `${label}:script-src 含写死的 nonce(等同公开的 unsafe-inline)`, csp)
  }
  if (scriptClean) add('pass', `${label}:script-src 未出现 unsafe-inline / data: / * / nonce`)
  let requiredClean = true
  for (const [name, expected] of Object.entries(REQUIRED)) {
    const actual = directives[name]
    if (!actual) {
      requiredClean = false
      add('fail', `${label}:缺少 ${name}`, csp)
    } else if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      requiredClean = false
      add('fail', `${label}:${name} 应为 ${expected.join(' ')}`, actual.join(' '))
    }
  }
  if (requiredClean) {
    add('pass', `${label}:frame-src 'none' / object-src 'none' / base-uri 'self' / frame-ancestors 'self' / form-action 'self' 齐全`)
  }
  return directives
}

// ── 离线:仓库里的 _headers ─────────────────────────────────────
const headersText = readFileSync(HEADERS_FILE, 'utf8')
const cspLines = headersText.split(/\r?\n/).filter((l) => /^\s*Content-Security-Policy:/i.test(l))
if (cspLines.length !== 1) add('fail', '_headers 应只有一份 CSP 定义', `实际 ${cspLines.length} 份`)
const repoCsp = (cspLines[0] || '').replace(/^\s*Content-Security-Policy:\s*/i, '').trim()
if (!repoCsp) add('fail', 'public/_headers 里找不到 Content-Security-Policy', HEADERS_FILE)
else {
  const directives = auditCsp('仓库', repoCsp)
  if (cspLines[0].length >= 2000) add('fail', 'CSP 单行超过 Cloudflare Pages 的 2000 字符上限', `${cspLines[0].length}`)
  else add('pass', '仓库 CSP 单行长度在 2000 字符内', `${cspLines[0].length}`)
  if (/Content-Security-Policy-Report-Only/i.test(headersText)) add('warn', '_headers 里存在 Report-Only 影子定义')
  // beacon 与照片主机必须精确在册
  if (!allows(directives['script-src'], 'static.cloudflareinsights.com')) {
    add('warn', 'script-src 未放行 static.cloudflareinsights.com', 'Web Analytics 仍启用时,beacon 会在控制台报错')
  } else {
    add('pass', 'script-src 精确放行 static.cloudflareinsights.com')
  }
  if (!allows(directives['img-src'], 't.plnspttrs.net')) {
    add('fail', 'img-src 未放行 t.plnspttrs.net', 'Worker /photo 的缩略图会被浏览器拦掉')
  } else {
    add('pass', 'img-src 精确放行 t.plnspttrs.net')
  }
}

// ── 线上核对 ───────────────────────────────────────────────────
const get = async (url, init = {}) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  return res
}

if (LIVE) {
  try {
    const res = await get(SITE, { headers: { 'user-agent': 'geopulse-csp-check/1.0', accept: 'text/html' } })
    const liveCsp = res.headers.get('content-security-policy') || ''
    if (!liveCsp) add('fail', '线上响应没有 Content-Security-Policy', SITE)
    else {
      const liveDirectives = auditCsp('线上', liveCsp)
      if (liveCsp.trim() === repoCsp) add('pass', '线上 CSP 与仓库一致')
      else add('warn', '线上 CSP 与仓库不一致(改动尚未部署,或被边缘改写)', '以仓库为准,部署后复跑本脚本')

      const html = await res.text()
      const hasBeacon = /static\.cloudflareinsights\.com\/beacon\.min\.js/.test(html)
      const hasJsd = /challenge-platform\/scripts\/jsd\/main\.js/.test(html)
      add('pass', `线上注入检测:beacon=${hasBeacon ? '有' : '无'} jsd=${hasJsd ? '有' : '无'}`)
      if (hasBeacon && !allows(liveDirectives['script-src'], 'static.cloudflareinsights.com')) {
        add('warn', '线上仍会拦掉 Web Analytics beacon(控制台 1 条报错)')
      }
      if (hasJsd && !liveDirectives['script-src']?.includes("'unsafe-inline'")) {
        add('warn', '线上仍会拦掉 jsd 内联引导(控制台 1 条报错)', '每次请求内容不同,无法用固定 hash 放行;需在 Cloudflare 侧关掉注入')
      }
    }
  } catch (err) {
    add('fail', '拉取线上首页失败', String(err?.message || err))
  }

  // 上游 /photo 返回的图片主机必须都在 img-src 白名单里
  const seen = new Set()
  for (const hex of PHOTO_HEXES) {
    try {
      const res = await get(`${API}/photo?hex=${hex}`)
      if (!res.ok) {
        add('warn', `/photo?hex=${hex} 返回 ${res.status}`)
        continue
      }
      const body = await res.json()
      for (const photo of body.photos || []) {
        for (const key of ['thumbnail', 'thumbnail_large']) {
          const src = photo[key]?.src
          if (!src) continue
          const host = new URL(src).host
          seen.add(host)
          if (!allows(parseCsp(repoCsp)['img-src'], host)) {
            add('fail', `/photo 返回的 ${host} 未被 img-src 放行`, src)
          }
        }
      }
    } catch (err) {
      add('warn', `/photo?hex=${hex} 请求失败`, String(err?.message || err))
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  if (seen.size) add('pass', `/photo 抽样覆盖到的图片主机:${[...seen].sort().join(', ')}`)
  else add('warn', '/photo 抽样没有拿到任何图片,白名单覆盖未验证')
}

// ── 输出 ───────────────────────────────────────────────────────
const mark = { pass: '✓', warn: '!', fail: '✗' }
for (const r of results) console.log(`${mark[r.level]} [${r.level}] ${r.title}${r.detail ? ` — ${r.detail}` : ''}`)
const failed = results.filter((r) => r.level === 'fail').length
const warned = results.filter((r) => r.level === 'warn').length
console.log(`\n${results.length - failed - warned} passed, ${warned} warn, ${failed} fail${LIVE ? '（含线上核对）' : '（离线）'}`)
process.exit(failed ? 1 : 0)

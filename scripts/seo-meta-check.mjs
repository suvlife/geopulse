// SEO 元信息自检:校验 index.html 的 title / description / canonical / Open Graph /
// Twitter Card / theme-color 与 JSON-LD 结构化数据。
//
// 除格式与相互一致性外,还把元数据里的"事实"(站点域名、版本号、许可证、代码仓库)
// 与仓库内的真实来源交叉核对(README、package.json、LICENSE、git remote),
// 防止结构化数据写出与项目不符的内容。
//
// 用法: node scripts/seo-meta-check.mjs [index.html 路径]
// 退出码: 0 = 通过(可含警告)  1 = 存在错误  2 = 用法或文件错误
//
// 仅依赖 Node 内置模块,不联网。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = '用法: node scripts/seo-meta-check.mjs [index.html 路径]'

// ── 站点约定 ──
const MODULES = ['台风', '地震', '航班', '卫星', '船舶'] // 站点实际提供的五个模块
const TITLE_MAX_WIDTH = 60 // 约 30 个汉字,超过容易被搜索结果截断
const DESC_MIN_WIDTH = 40
const DESC_MAX_WIDTH = 160 // 约 80 个汉字

// ── HTML 解析(零依赖,只关心 <head> 里的标签) ──
const TAG_RE = /<([a-zA-Z][^\s/>]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    const lower = body.toLowerCase()
    if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]
    if (lower[0] !== '#') return whole
    const cp = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10)
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole
  })
}

function parseAttrs(src) {
  const attrs = {}
  for (const m of src.matchAll(ATTR_RE)) {
    const name = m[1].toLowerCase()
    if (!Object.hasOwn(attrs, name)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function parseTags(src) {
  return [...src.matchAll(TAG_RE)].map((m) => ({ name: m[1].toLowerCase(), attrs: parseAttrs(m[2]) }))
}

// ── 通用工具 ──
const norm = (s) => s.replace(/\s+/g, ' ').trim()
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

// 估算搜索结果中的显示宽度:中日韩文字与全角标点按 2 计,其余按 1 计
const width = (s) => [...s].reduce((n, ch) => n + (ch.codePointAt(0) >= 0x2e80 ? 2 : 1), 0)

const missingModules = (text) => MODULES.filter((m) => !text.includes(m))

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const toHttpsUrl = (value) => {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

function gitOrigin() {
  try {
    const out = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim() || null
  } catch {
    return null
  }
}

// git@github.com:owner/repo.git / ssh://git@host/owner/repo / https://host/owner/repo.git
//   → https://host/owner/repo
function normalizeRepo(url) {
  let s = url.trim()
  const ssh = s.match(/^(?:ssh:\/\/)?[^@\s/]+@([^:/\s]+)[:/](.+)$/)
  if (ssh) s = `https://${ssh[1]}/${ssh[2]}`
  return s.replace(/^http:\/\//, 'https://').replace(/\.git$/, '').replace(/\/+$/, '')
}

// ── 结果收集与输出 ──
const ICON = { pass: '✓', warn: '⚠', error: '✗', skip: '–' }
const COLOR = { pass: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m', skip: '\x1b[90m' }

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE)
    return 0
  }
  if (argv.length > 1 || argv.some((a) => a.startsWith('-'))) {
    console.error(USAGE)
    return 2
  }
  const target = resolve(argv[0] ?? join(root, 'index.html'))
  let raw
  try {
    raw = readFileSync(target, 'utf8')
  } catch (e) {
    console.error(`无法读取 ${target}: ${e.message}`)
    return 2
  }

  const results = []
  let group = ''
  const record = (level, label, detail = '') => results.push({ group, level, label, detail })
  // expect: 不满足即错误;advise: 不满足只警告
  const expect = (ok, label, okDetail = '', failDetail = '') =>
    record(ok ? 'pass' : 'error', label, ok ? okDetail : failDetail)
  const advise = (ok, label, okDetail = '', failDetail = '') =>
    record(ok ? 'pass' : 'warn', label, ok ? okDetail : failDetail)
  const skip = (label, detail) => record('skip', label, detail)

  function report() {
    const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
    const rel = relative(process.cwd(), target)
    console.log(`SEO 元信息自检: ${rel && !rel.startsWith('..') ? rel : target}`)
    let last = null
    for (const r of results) {
      if (r.group !== last) {
        console.log(`\n${r.group}`)
        last = r.group
      }
      const icon = useColor ? `${COLOR[r.level]}${ICON[r.level]}\x1b[0m` : ICON[r.level]
      console.log(`  ${icon} ${r.label}${r.detail ? ` — ${r.detail}` : ''}`)
    }
    const n = (level) => results.filter((r) => r.level === level).length
    console.log(
      `\n${n('error') ? '未通过' : '通过'}: ${n('pass')} 项通过, ${n('warn')} 项警告, ${n('error')} 项错误, ${n('skip')} 项跳过`
    )
    return n('error') ? 1 : 0
  }

  // ── 文档结构 ──
  const doc = raw.replace(/<!--[\s\S]*?-->/g, '') // 注释里的标签不参与检查
  const headMatch = doc.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)
  if (!headMatch) {
    group = '基础'
    expect(false, '<head>', '', '未找到 <head> 元素')
    return report()
  }
  const head = headMatch[1]
  const htmlTag = parseTags(doc.slice(0, headMatch.index)).find((t) => t.name === 'html')
  const scripts = [...head.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map((m) => ({
    attrs: parseAttrs(m[1]),
    text: m[2],
  }))
  const jsonLd = scripts.filter((s) => (s.attrs.type ?? '').toLowerCase() === 'application/ld+json')
  // 解析标签前先剔除 script/style 正文,避免正文被误认成标签
  const tags = parseTags(head.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ''))

  // meta 按 property/name 归组;重复声明视为错误
  const metaMap = new Map()
  for (const { attrs } of tags.filter((t) => t.name === 'meta')) {
    const key = norm(attrs.property ?? attrs.name ?? '').toLowerCase()
    if (!key) continue
    if (!metaMap.has(key)) metaMap.set(key, [])
    metaMap.get(key).push(norm(attrs.content ?? ''))
  }
  const getMeta = (key) => {
    const list = metaMap.get(key) ?? []
    if (list.length === 0) return { value: null, problem: '缺失' }
    if (list.length > 1) return { value: null, problem: `重复声明 ${list.length} 次` }
    if (!list[0]) return { value: null, problem: 'content 为空' }
    return { value: list[0], problem: null }
  }
  // 期望与另一处文案一致;另一处本身缺失时,退化为只检查本标签是否已声明
  function expectMetaEquals(key, expected, expectedName, { required = true } = {}) {
    const { value, problem } = getMeta(key)
    if (problem) {
      record(required ? 'error' : 'warn', key, required ? problem : `${problem}(会回退到 ${expectedName})`)
    } else if (expected) {
      expect(value === expected, key, `与 ${expectedName} 一致`, `与 ${expectedName} 不一致: "${value}"`)
    } else {
      expect(true, key, value)
    }
  }

  // ── 基础 ──
  group = '基础'
  const lang = norm(htmlTag?.attrs.lang ?? '')
  expect(Boolean(lang), '<html lang>', `lang="${lang}"`, '缺失 lang')
  if (lang) advise(/^zh\b/i.test(lang), 'lang 与站点语言', '', `lang="${lang}" 不是中文语言标记`)
  expect(
    /<meta\b[^>]*\bcharset\s*=\s*["']?utf-8\b/i.test(raw.slice(0, 1024)),
    '<meta charset>',
    'UTF-8,位于前 1024 字节内',
    '未在前 1024 字节内声明 UTF-8'
  )
  const viewport = getMeta('viewport')
  expect(
    Boolean(viewport.value?.includes('width=device-width')),
    '<meta viewport>',
    viewport.value ?? '',
    viewport.problem ?? `未包含 width=device-width: "${viewport.value}"`
  )

  // ── 标题与描述 ──
  group = '标题与描述'
  const titleTags = [...head.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)]
  const title = titleTags.length === 1 ? norm(decodeEntities(titleTags[0][1])) : ''
  if (!title) {
    expect(false, '<title>', '', titleTags.length === 0 ? '缺失' : titleTags.length > 1 ? `重复声明 ${titleTags.length} 次` : '内容为空')
  } else {
    expect(true, '<title>', title)
    advise(
      width(title) <= TITLE_MAX_WIDTH,
      '<title> 长度',
      `宽度 ${width(title)}/${TITLE_MAX_WIDTH}`,
      `宽度 ${width(title)} 超过 ${TITLE_MAX_WIDTH},搜索结果中可能被截断`
    )
    const missing = missingModules(title)
    expect(missing.length === 0, '<title> 覆盖五模块', MODULES.join('/'), `缺少: ${missing.join('、')}`)
  }

  const descMeta = getMeta('description')
  const description = descMeta.value
  if (!description) {
    expect(false, 'meta description', '', descMeta.problem)
  } else {
    expect(true, 'meta description', description)
    advise(
      width(description) >= DESC_MIN_WIDTH && width(description) <= DESC_MAX_WIDTH,
      'meta description 长度',
      `宽度 ${width(description)}/${DESC_MAX_WIDTH}`,
      `宽度 ${width(description)} 不在 ${DESC_MIN_WIDTH}–${DESC_MAX_WIDTH} 之间,可能被截断或信息不足`
    )
    const missing = missingModules(description)
    expect(missing.length === 0, 'meta description 覆盖五模块', MODULES.join('/'), `缺少: ${missing.join('、')}`)
  }

  // ── Canonical ──
  group = 'Canonical'
  const canonicalLinks = tags.filter(
    (t) => t.name === 'link' && (t.attrs.rel ?? '').toLowerCase().split(/\s+/).includes('canonical')
  )
  let canonical = null
  if (canonicalLinks.length !== 1) {
    expect(false, 'link rel="canonical"', '', canonicalLinks.length === 0 ? '缺失' : `重复声明 ${canonicalLinks.length} 次`)
  } else {
    const href = norm(canonicalLinks[0].attrs.href ?? '')
    const u = toHttpsUrl(href)
    if (!u) {
      expect(false, 'link rel="canonical"', '', `"${href}" 不是 https 绝对地址`)
    } else if (u.search || u.hash) {
      expect(false, 'link rel="canonical"', '', `不应带查询参数或片段: "${href}"`)
    } else {
      canonical = u.href
      expect(true, 'link rel="canonical"', canonical)
      advise(href === u.href, 'canonical 规范写法', '', `建议写成 ${u.href}(当前为 "${href}")`)
    }
  }

  // 校验图片地址:必须是 https 绝对地址;同源图片必须在 public/ 下真实存在(否则构建后是 404)
  function checkImage(key) {
    const { value, problem } = getMeta(key)
    if (problem) return { declared: false, url: null }
    const u = toHttpsUrl(value)
    if (!u) {
      expect(false, key, '', `"${value}" 不是 https 绝对地址`)
      return { declared: true, url: null }
    }
    if (canonical && u.origin === new URL(canonical).origin) {
      const pubDir = resolve(join(root, 'public'))
      let pathname
      try {
        pathname = decodeURIComponent(u.pathname)
      } catch {
        pathname = u.pathname
      }
      const file = resolve(pubDir, `.${pathname}`)
      if (file !== pubDir && !file.startsWith(pubDir + sep)) {
        expect(false, key, '', `路径越出 public/: ${pathname}`)
        return { declared: true, url: null }
      }
      if (!existsSync(file)) {
        expect(false, key, '', `同源图片不存在: public${pathname}(构建后会是 404)`)
        return { declared: true, url: null }
      }
      expect(true, key, `${value}(public${pathname} 存在)`)
    } else {
      expect(true, key, `${value}(站外图片,未联网校验)`)
    }
    return { declared: true, url: u.href }
  }

  // ── Open Graph ──
  group = 'Open Graph'
  const ogType = getMeta('og:type')
  expect(ogType.value === 'website', 'og:type', 'website', ogType.problem ?? `应为 website,实际为 "${ogType.value}"`)
  const ogSiteName = getMeta('og:site_name')
  expect(ogSiteName.value !== null, 'og:site_name', ogSiteName.value ?? '', ogSiteName.problem)
  expectMetaEquals('og:title', title, '<title>')
  expectMetaEquals('og:description', description, 'meta description')
  expectMetaEquals('og:url', canonical, 'canonical')
  const ogLocale = getMeta('og:locale')
  expect(
    ogLocale.value !== null && lang !== '' && ogLocale.value.replace(/_/g, '-').toLowerCase() === lang.toLowerCase(),
    'og:locale',
    ogLocale.value ?? '',
    ogLocale.problem ?? `"${ogLocale.value}" 与 html lang "${lang}" 不对应`
  )
  const ogImage = checkImage('og:image')
  if (!ogImage.declared) {
    advise(false, 'og:image', '', '未声明:仓库暂无分享图,补图后请加上 og:image(建议 1200×630,放在 public/ 下)')
  }

  // ── Twitter Card ──
  group = 'Twitter Card'
  const card = getMeta('twitter:card')
  const cardValid = card.value === 'summary' || card.value === 'summary_large_image'
  expect(
    cardValid,
    'twitter:card',
    card.value ?? '',
    card.problem ?? `应为 summary 或 summary_large_image,实际为 "${card.value}"`
  )
  expectMetaEquals('twitter:title', title, 'og:title', { required: false })
  expectMetaEquals('twitter:description', description, 'og:description', { required: false })
  const twImage = checkImage('twitter:image')
  if (card.value === 'summary_large_image' && !ogImage.url && !twImage.url) {
    expect(false, 'summary_large_image 的图片', '', '缺少 og:image / twitter:image')
  }
  if (ogImage.url || twImage.url) {
    advise(card.value === 'summary_large_image', '卡片类型与图片', '', '已有图片,建议 twitter:card 改为 summary_large_image')
  }

  // ── theme-color ──
  group = 'theme-color'
  const themeColor = getMeta('theme-color')
  const hexColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
  const themeHex = themeColor.value && hexColor.test(themeColor.value) ? themeColor.value : null
  expect(themeHex !== null, 'meta theme-color', themeHex ?? '', themeColor.problem ?? `不是十六进制颜色: "${themeColor.value}"`)
  if (themeHex) {
    const css = readText(join(root, 'src', 'styles.css'))
    const bg = css?.match(/--bg:\s*(#[0-9a-f]{3,8})\s*;/i)?.[1]
    if (!bg) {
      skip('theme-color 与页面背景一致', '未在 src/styles.css 找到 --bg')
    } else {
      advise(
        bg.toLowerCase() === themeHex.toLowerCase(),
        'theme-color 与页面背景一致',
        `与 src/styles.css 的 --bg ${bg} 一致`,
        `--bg 为 ${bg},与 theme-color ${themeHex} 不一致`
      )
    }
  }

  // ── 结构化数据 (JSON-LD) ──
  group = '结构化数据 (JSON-LD)'
  const nodes = []
  const contexts = []
  if (jsonLd.length === 0) {
    expect(false, 'ld+json 脚本', '', '缺失 <script type="application/ld+json">')
  }
  for (const [i, s] of jsonLd.entries()) {
    let data
    try {
      data = JSON.parse(s.text)
    } catch (e) {
      expect(false, `JSON-LD #${i + 1} 语法`, '', `JSON 解析失败: ${e.message}`)
      continue
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.['@graph']) ? data['@graph'] : [data]
    for (const node of list) {
      if (!node || typeof node !== 'object' || typeof node['@type'] !== 'string') {
        expect(false, `JSON-LD #${i + 1} 节点`, '', '每个节点必须带字符串类型的 @type')
        continue
      }
      contexts.push(node['@context'] ?? (Array.isArray(data) ? undefined : data['@context']))
      nodes.push(node)
    }
  }
  if (contexts.length > 0) {
    const distinct = [...new Set(contexts)]
    expect(
      distinct.length === 1 && distinct[0] === 'https://schema.org',
      '@context',
      'https://schema.org',
      `应为 "https://schema.org",实际为 ${JSON.stringify(distinct)}`
    )
  }
  const ofType = (...types) => nodes.filter((n) => types.includes(n['@type']))
  const sites = ofType('WebSite')
  const apps = ofType('WebApplication', 'SoftwareApplication')
  const site = sites.length === 1 ? sites[0] : null
  const app = apps.length === 1 ? apps[0] : null
  expect(sites.length === 1, 'WebSite 节点', '1 个', sites.length === 0 ? '缺失' : `重复 ${sites.length} 个`)
  expect(apps.length === 1, 'WebApplication 节点', '1 个', apps.length === 0 ? '缺失' : `重复 ${apps.length} 个`)

  if (site) {
    expect(
      ogSiteName.value !== null && site.name === ogSiteName.value,
      'WebSite.name',
      `与 og:site_name 一致: ${site.name}`,
      `WebSite.name "${site.name}" 与 og:site_name "${ogSiteName.value}" 不一致`
    )
    if (canonical) {
      expect(site.url === canonical, 'WebSite.url', '与 canonical 一致', `"${site.url}" 与 canonical "${canonical}" 不一致`)
    }
    expect(
      isNonEmptyString(site.inLanguage) && lang !== '' && site.inLanguage.toLowerCase() === lang.toLowerCase(),
      'WebSite.inLanguage',
      `与 html lang 一致: ${site.inLanguage}`,
      `"${site.inLanguage}" 与 html lang "${lang}" 不一致`
    )
    if (description) {
      expect(site.description === description, 'WebSite.description', '与 meta description 一致', '与 meta description 不一致')
    }
  }

  if (app) {
    expect(
      ogSiteName.value !== null && app.name === ogSiteName.value,
      'WebApplication.name',
      `与 og:site_name 一致: ${app.name}`,
      `WebApplication.name "${app.name}" 与 og:site_name "${ogSiteName.value}" 不一致`
    )
    if (canonical) {
      expect(app.url === canonical, 'WebApplication.url', '与 canonical 一致', `"${app.url}" 与 canonical "${canonical}" 不一致`)
    }
    if (description) {
      expect(app.description === description, 'WebApplication.description', '与 meta description 一致', '与 meta description 不一致')
    }
    expect(isNonEmptyString(app.applicationCategory), 'WebApplication.applicationCategory', app.applicationCategory ?? '', '缺失或为空')
    expect(isNonEmptyString(app.operatingSystem), 'WebApplication.operatingSystem', app.operatingSystem ?? '', '缺失或为空')
    for (const key of ['@id', 'license', 'codeRepository']) {
      if (Object.hasOwn(app, key)) {
        expect(Boolean(toHttpsUrl(app[key])), `WebApplication.${key} 是 https 绝对地址`, app[key], `不是 https 绝对地址: "${app[key]}"`)
      }
    }
    if (Object.hasOwn(app, 'sameAs')) {
      const sameAs = Array.isArray(app.sameAs) ? app.sameAs : []
      expect(sameAs.length > 0 && sameAs.every((v) => toHttpsUrl(v)), 'WebApplication.sameAs 是 https 绝对地址数组', sameAs.join(', '), '应为非空的 https 绝对地址数组')
    }
    // 免费应用:price 必须为 0,且与 isAccessibleForFree 一致
    const offers = app.offers
    const price = offers?.price
    const free = price === 0 || price === '0'
    expect(offers?.['@type'] === 'Offer' && free, 'offers.price', `${price} ${offers?.priceCurrency ?? ''}`.trim(), offers ? `免费应用,price 应为 0,实际为 ${JSON.stringify(price)}` : '缺失 offers')
    if (offers) {
      expect(/^[A-Z]{3}$/.test(offers.priceCurrency ?? ''), 'offers.priceCurrency', offers.priceCurrency ?? '', `应为三位大写货币代码,实际为 "${offers.priceCurrency}"`)
      expect(app.isAccessibleForFree === true, 'isAccessibleForFree', 'true', `price 为 0 时应为 true,实际为 ${JSON.stringify(app.isAccessibleForFree)}`)
    }
    const features = Array.isArray(app.featureList) ? app.featureList.filter(isNonEmptyString) : []
    expect(features.length > 0, 'featureList', `${features.length} 条`, '缺失或为空')
    const uncovered = MODULES.filter((m) => !features.some((f) => f.includes(m)))
    expect(uncovered.length === 0, 'featureList 覆盖五模块', MODULES.join('/'), `未覆盖: ${uncovered.join('、')}`)
    if (Object.hasOwn(app, 'isPartOf')) {
      expect(site !== null && app.isPartOf?.['@id'] === site['@id'], 'isPartOf 指向 WebSite', app.isPartOf?.['@id'] ?? '', 'isPartOf.@id 未指向 WebSite 节点的 @id')
    }
    const unverified = ['aggregateRating', 'review', 'ratingValue', 'reviewCount'].filter((k) => Object.hasOwn(app, k))
    advise(unverified.length === 0, '无未核实的评分/评论字段', '', `存在 ${unverified.join(', ')}:仓库内没有可核对的评分数据,搜索引擎可能忽略或处罚`)
  }

  // ── 与仓库事实核对 ──
  group = '与仓库事实核对'
  const readme = readText(join(root, 'README.md'))
  if (canonical && readme !== null) {
    const origin = new URL(canonical).origin
    expect(readme.includes(origin), 'canonical 域名记载于 README', origin, `README 中未找到 ${origin}`)
  } else if (canonical) {
    skip('canonical 域名记载于 README', 'README.md 不可读')
  }

  if (app) {
    let pkg = null
    try {
      pkg = JSON.parse(readText(join(root, 'package.json')) ?? 'null')
    } catch {
      pkg = null
    }
    if (pkg?.version) {
      expect(
        app.softwareVersion === pkg.version,
        'softwareVersion 与 package.json 一致',
        pkg.version,
        `结构化数据为 "${app.softwareVersion}",package.json 为 "${pkg.version}"`
      )
    } else {
      skip('softwareVersion 与 package.json 一致', 'package.json 不可读')
    }

    const licenseText = readText(join(root, 'LICENSE'))
    if (licenseText === null) {
      skip('license 与 LICENSE 文件一致', 'LICENSE 不可读')
    } else {
      const isMit = /^MIT License\b/m.test(licenseText)
      expect(
        isMit && /^https:\/\/opensource\.org\/licenses\/MIT\/?$/i.test(app.license ?? ''),
        'license 与 LICENSE 文件一致',
        app.license ?? '',
        isMit ? `LICENSE 为 MIT,但 license 字段为 "${app.license}"` : 'LICENSE 文件不是 MIT'
      )
    }

    const remote = gitOrigin()
    if (remote === null) {
      skip('codeRepository 与 git remote 一致', '未取到 git remote origin')
    } else {
      const repo = normalizeRepo(remote)
      expect(
        app.codeRepository === repo,
        'codeRepository 与 git remote 一致',
        repo,
        `结构化数据为 "${app.codeRepository}",git remote origin 为 "${repo}"`
      )
      expect(
        Array.isArray(app.sameAs) && app.sameAs.includes(repo),
        'sameAs 包含代码仓库',
        repo,
        `sameAs 未包含 ${repo}`
      )
    }
  }

  return report()
}

process.exitCode = main()

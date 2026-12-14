#!/usr/bin/env node
/**
 * check-contrast-tokens.mjs —— GeoPulse 深色主题的对比度自检（零依赖，仅 Node 内置模块）
 *
 * 口径
 *   · 色值全部从 src/styles/tokens.css 的 :root 读取（--gp-*），不从这里写死；
 *   · 模块识别色同样只从 tokens 的 --gp-mode-* 读取；并在 styles.css 校验
 *     :has 兜底、.app[data-mode]、.panel[data-mode] 三个最终生效选择器都指向同一令牌，
 *     任一处漂移就报错退出（防止样式改了、校验还报旧数）；
 *   · 半透明表面按浏览器默认合成方式先叠到"最坏底色"上再算：
 *       暗底图 = --gp-bg；亮底图 = 纯白（卫星影像 / 浅色底图最坏情况）。
 *   · 判定线：正文、链接与普通小字一律 4.5:1（A-37：--gp-text-3 不再降格到 3:1）；
 *     描边只报告不判定（它们不是识别控件的唯一线索）。
 *
 * 用法
 *   node scripts/check-contrast-tokens.mjs            表格 + 汇总
 *   node scripts/check-contrast-tokens.mjs --json     JSON
 *   node scripts/check-contrast-tokens.mjs --quiet    只输出汇总与不达标项
 * 退出码：0 全部达标 · 1 存在不达标项 · 2 解析失败
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const tokensCss = readFileSync(here('../src/styles/tokens.css'), 'utf8')
const stylesCss = readFileSync(here('../src/styles.css'), 'utf8')

/* ── 颜色数学 ─────────────────────────────────────────────────── */
const srgbToLinear = (v8) => {
  const v = v8 / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
const luminance = ([r, g, b]) =>
  0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
const contrastRatio = (a, b) => {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
const composite = (fg, bg) => {
  const a = fg[3] ?? 1
  if (a >= 1) return [fg[0], fg[1], fg[2], 1]
  return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a))).concat(1)
}
const toHex = (rgb) =>
  '#' + rgb.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()

function parseColor(raw) {
  const v = String(raw).trim()
  if (v === 'transparent') return [0, 0, 0, 0]
  const hex = v.match(/^#([0-9a-f]{3,8})$/i)
  if (hex) {
    let h = hex[1]
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('')
    if (h.length !== 6 && h.length !== 8) return null
    const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
    return h.length === 8 ? [...rgb, parseInt(h.slice(6, 8), 16) / 255] : [...rgb, 1]
  }
  const fn = v.match(/^rgba?\(([^)]*)\)$/i)
  if (fn) {
    const [rgbPart, aPart] = fn[1].split('/')
    const parts = rgbPart.trim().split(/[\s,]+/).filter(Boolean)
    if (parts.length < 3) return null
    const channels = parts.slice(0, 3).map((p) => {
      const n = parseFloat(p)
      return p.endsWith('%') ? (n / 100) * 255 : n
    })
    const alphaRaw = (aPart ?? parts[3] ?? '1').trim()
    const alpha = alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw)
    if (channels.some(Number.isNaN) || Number.isNaN(alpha)) return null
    return [...channels.map((c) => Math.min(255, Math.max(0, Math.round(c)))), Math.min(1, Math.max(0, alpha))]
  }
  return null
}

/* ── 读取令牌 ─────────────────────────────────────────────────── */
/* 取第一个 :root { … } 块（按花括号配平，不依赖注释里的分隔标记） */
const rootStart = tokensCss.indexOf(':root')
const open = tokensCss.indexOf('{', rootStart)
let depth = 0
let rootEnd = open
for (let i = open; i < tokensCss.length; i++) {
  if (tokensCss[i] === '{') depth++
  else if (tokensCss[i] === '}') {
    depth--
    if (depth === 0) { rootEnd = i; break }
  }
}
const rootBlock = tokensCss.slice(open + 1, rootEnd)
const tokens = {}
for (const m of rootBlock.matchAll(/(--gp-[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
  tokens[m[1]] = m[2].replace(/\s+/g, ' ').trim()
}

function token(name) {
  const raw = tokens[name]
  if (raw === undefined) throw new Error(`tokens.css 里找不到令牌 ${name}`)
  const ref = raw.match(/^var\(\s*(--gp-[a-z0-9-]+)\s*\)$/i)
  const c = parseColor(ref ? tokens[ref[1]] : raw)
  if (!c) throw new Error(`令牌 ${name} 不是颜色：${raw}`)
  return c
}

const MODE_IDS = ['typhoon', 'quake', 'flight', 'satellite', 'ship']
const REQUIRED = [
  '--gp-bg', '--gp-bg-elev', '--gp-surface', '--gp-surface-2', '--gp-border', '--gp-border-strong',
  '--gp-text', '--gp-text-2', '--gp-text-3', '--gp-accent', '--gp-accent-2', '--gp-ok', '--gp-warn',
  '--gp-danger', '--gp-radius-sm', '--gp-radius-md', '--gp-radius-lg', '--gp-shadow-sm', '--gp-shadow-md',
  '--gp-shadow-lg', '--gp-space-1', '--gp-space-2', '--gp-space-3', '--gp-space-4', '--gp-space-5',
  '--gp-space-6', '--gp-font-sans', '--gp-font-mono', '--gp-dur-fast', '--gp-dur-base',
  ...MODE_IDS.map((id) => `--gp-mode-${id}`),
]
const missing = REQUIRED.filter((t) => !(t in tokens))
if (missing.length) {
  console.error(`tokens.css 缺少必须提供的令牌：${missing.join('、')}`)
  process.exit(2)
}

/* 模块识别色：唯一色源在 tokens.css；styles.css 三个最终生效上下文必须都引用同一令牌 */
const modeToken = (id, suffix = '') => {
  const name = `--gp-mode-${id}${suffix}`
  if (!(name in tokens)) {
    console.error(`tokens.css 缺少模块色令牌 ${name}`)
    process.exit(2)
  }
  return name
}
const failSelector = (msg) => {
  console.error(`styles.css 模块色选择器校验失败：${msg}`)
  process.exit(2)
}
const SELECTOR_CONTEXTS = [
  ['app', (id) => `.app[data-mode="${id}"]`],
  ['panel', (id) => `.panel[data-mode="${id}"]`],
  ['has', (id) => `.app:where(:has(.tabs .tab:nth-child(${MODE_IDS.indexOf(id) + 1}).active))`],
]
for (const [, selectorOf] of SELECTOR_CONTEXTS) {
  for (const id of MODE_IDS) {
    const escaped = selectorOf(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 同一选择器可能出现多次,只有最后一条规则是“最终生效”的;必须校验最后一条。
    const matches = [...stylesCss.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g'))]
    if (!matches.length) failSelector(`找不到 ${selectorOf(id)} 的规则`)
    const decl = matches[matches.length - 1][1]
    for (const suffix of ['', '-soft', '-line']) {
      const tok = modeToken(id, suffix)
      if (!new RegExp(`${suffix ? `--module-${suffix.replace('-', '')}` : '--module'}:\\s*var\\(\\s*${tok}\\s*\\)`).test(decl)) {
        failSelector(`${selectorOf(id)} 的最终生效 --module${suffix} 未指向 ${tok}`)
      }
    }
    // 若还有后置的裸色值 --module 覆盖,最终生效值就不再来自 token
    const laterHex = [...stylesCss.matchAll(new RegExp(`${escaped}\\s*\\{\\s*--module:\\s*#`, 'g'))]
    if (laterHex.length) failSelector(`${selectorOf(id)} 仍有裸色值 --module（色值必须只来自 tokens）`)
  }
}
const moduleColors = Object.fromEntries(MODE_IDS.map((id) => [id, token(modeToken(id))]))

/* 组件字面色：必须真的出现在 styles.css 里，否则说明样式改了而校验没跟上 */
function literal(hex, where) {
  if (!stylesCss.includes(hex)) {
    console.error(`styles.css 里找不到 ${where} 的字面色 ${hex}（样式改了？请同步本脚本）`)
    process.exit(2)
  }
  return parseColor(hex)
}

/* ── 背景上下文（半透明先合成到最坏底色） ─────────────────────────── */
const bg = token('--gp-bg')
const elev = token('--gp-bg-elev')
const panelDark = composite(token('--gp-surface'), bg)
const panelBright = composite(token('--gp-surface'), [255, 255, 255, 1])

const CONTEXTS = {
  '画布 --gp-bg': bg,
  '抬升 --gp-bg-elev': elev,
  '面板@暗底图': panelDark,
  '面板@亮底图': panelBright,
  '卡片@暗底图': composite(token('--gp-surface-2'), panelDark),
  '卡片@亮底图': composite(token('--gp-surface-2'), panelBright),
  '悬停@亮底图': composite(token('--gp-surface-3'), panelBright),
}

/* ── 清单 ─────────────────────────────────────────────────────── */
const pairs = []
const add = (fgName, fg, bgName, bgColor, required, note = '') =>
  pairs.push({ fgName, fg, bgName, bg: bgColor, required, note })

const TEXT = [
  ['--gp-text', 4.5, '正文'],
  ['--gp-text-2', 4.5, '次要正文'],
  // A-37:--gp-text-3 用于 11–12px 普通小字,按 WCAG AA 普通文本要求 4.5:1
  ['--gp-text-3', 4.5, '次要/微标签'],
]
for (const [name, required, note] of TEXT) {
  for (const [bgName, bgColor] of Object.entries(CONTEXTS)) {
    add(name, token(name), bgName, bgColor, required, note)
  }
}

const ACCENTS = [
  ['--gp-accent', 4.5, '链接/焦点'],
  ['--gp-accent-2', 4.5, '悬停强调'],
  ['--gp-ok', 4.5, '实时'],
  ['--gp-warn', 4.5, '告警'],
  ['--gp-danger', 4.5, '错误'],
]
for (const [name, required, note] of ACCENTS) {
  for (const bgName of ['面板@暗底图', '面板@亮底图', '卡片@亮底图']) {
    add(name, token(name), bgName, CONTEXTS[bgName], required, note)
  }
}

/* 模块色：作为填充时上面压深墨（活动 tab / 播放键 / 跳转链接），作为文字/图标时压在面板上。
   三个最终生效上下文（.app / .panel / :has 兜底）共用同一令牌，这里对所有模块逐一校验。 */
const ink = literal('#05080f', '--ink')
for (const [mode, color] of Object.entries(moduleColors)) {
  add(`深墨 on --module(${mode})`, ink, '模块色实底', color, 4.5, '活动 tab 文字')
  for (const bgName of ['面板@亮底图', '面板@暗底图', '卡片@亮底图', '卡片@暗底图']) {
    add(`--module(${mode}) on ${bgName}`, color, bgName, CONTEXTS[bgName], 3, '模块色图标/箭头')
  }
}

/* 组件组合：字面色压在各自的浅色底上（底再叠到亮底图上） */
const onBright = (rgba) => composite(parseColor(rgba), panelBright)
add('--gp-accent-2 on .notice-tip', token('--gp-accent-2'), '.notice-tip@亮底图',
  onBright('rgba(90, 169, 255, 0.08)'), 4.5, '降级说明')
add('#ffc9c4 on .gp-state-error', literal('#ffc9c4', '.gp-state-error'), '.gp-state-error@亮底图',
  onBright('rgba(255, 123, 114, 0.1)'), 4.5, '错误状态块')
add('#ffe2a8 on .gp-state-warn', literal('#ffe2a8', '.gp-state-warn'), '.gp-state-warn@亮底图',
  onBright('rgba(255, 194, 71, 0.1)'), 4.5, '降级状态块')
add('#c9f5dc on .gp-state-live', literal('#c9f5dc', '.gp-state-live'), '.gp-state-live@亮底图',
  onBright('rgba(61, 220, 132, 0.08)'), 4.5, '实时状态块')
add('--gp-ok on .badge.live', token('--gp-ok'), '.badge.live@亮底图',
  onBright('rgba(61, 220, 132, 0.12)'), 4.5, '实时徽标')
add('--gp-warn on .badge.demo', token('--gp-warn'), '.badge.demo@亮底图',
  onBright('rgba(255, 194, 71, 0.12)'), 4.5, '演示徽标')
add('--gp-danger on .badge.error', token('--gp-danger'), '.badge.error@亮底图',
  onBright('rgba(255, 90, 90, 0.14)'), 4.5, '错误徽标')
add('--gp-text-3 on 禁用地图控件', token('--gp-text-3'), '--gp-bg-elev', elev, 4.5, '禁用态仍可读')

/* 只报告不判定：描边 */
const info = [
  { fgName: '--gp-border', fg: token('--gp-border'), bgName: '面板@暗底图', bg: panelDark },
  { fgName: '--gp-border-strong', fg: token('--gp-border-strong'), bgName: '面板@暗底图', bg: panelDark },
].map((p) => ({ ...p, required: null, note: '描边（不作为识别控件的唯一线索）' }))

/* ── 判定 ─────────────────────────────────────────────────────── */
const results = [...pairs, ...info].map((p) => {
  const fg = composite(p.fg, p.bg)
  const ratio = contrastRatio(fg, p.bg)
  return {
    ...p,
    fgHex: toHex(fg),
    bgHex: toHex(p.bg),
    ratio,
    pass: p.required === null ? true : ratio >= p.required,
    reported: p.required === null,
  }
})

const judged = results.filter((r) => !r.reported)
const failed = judged.filter((r) => !r.pass)
const quiet = process.argv.includes('--quiet')
const asJson = process.argv.includes('--json')

if (asJson) {
  console.log(JSON.stringify({
    tokens: 'src/styles/tokens.css',
    summary: { checked: judged.length, passed: judged.length - failed.length, failed: failed.length },
    results: results.map(({ fg, bg, ...rest }) => rest),
  }, null, 2))
} else {
  const wide = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/
  const w = (s) => [...String(s)].reduce((n, ch) => n + (wide.test(ch) ? 2 : 1), 0)
  const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - w(s)))
  const cols = [
    { key: 'fgName', title: '前景' },
    { key: 'fgHex', title: '前景色' },
    { key: 'bgName', title: '背景' },
    { key: 'bgHex', title: '合成底色' },
    { key: 'ratio', title: '对比度' },
    { key: 'required', title: '要求' },
    { key: 'result', title: '结果' },
  ]
  const rows = (quiet ? results.filter((r) => !r.pass || r.reported) : results).map((r) => ({
    ...r,
    ratio: r.ratio.toFixed(2) + ':1',
    required: r.reported ? '仅报告' : r.required.toFixed(1) + ':1',
    result: r.reported ? '·' : r.pass ? '✓' : '✗ 不达标',
  }))
  const widths = cols.map((c) => Math.max(w(c.title), ...rows.map((r) => w(r[c.key] ?? ''))))
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join('  ').trimEnd()
  console.log('令牌文件：src/styles/tokens.css（色值全部从 :root 读取）')
  console.log('最坏底色：暗底图 = --gp-bg；亮底图 = #ffffff（卫星影像 / 浅色底图）')
  console.log('')
  if (rows.length) {
    console.log(line(cols.map((c) => c.title)))
    console.log(widths.map((n) => '-'.repeat(n)).join('  '))
    for (const r of rows) console.log(line(cols.map((c) => r[c.key] ?? '')))
  }
  const text3 = judged.filter((r) => r.fgName === '--gp-text-3')
  const text3Strong = text3.filter((r) => r.ratio >= 4.5).length
  console.log('')
  console.log(`小计：${judged.length - failed.length}/${judged.length} 个组合达标；不达标 ${failed.length} 个；仅报告 ${results.length - judged.length} 个`)
  console.log(`其中 --gp-text-3（要求 4.5:1）在 ${text3Strong}/${text3.length} 个背景上达标`)
  if (failed.length) {
    console.log('不达标组合：')
    for (const r of failed) {
      console.log(`  ✗ ${r.fgName} ${r.fgHex} on ${r.bgName} ${r.bgHex} = ${r.ratio.toFixed(2)}:1（要求 ${r.required}:1）`)
    }
  }
}

process.exit(failed.length ? 1 : 0)

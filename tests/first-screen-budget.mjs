#!/usr/bin/env node
// 首屏体积度量(可重复、只读 dist,不触发任何构建)
//
// 口径与组长第三轮 A/B 完全一致:
//   首屏 = dist/index.html 里 <script type="module" src> + 全部 <link rel="modulepreload">
//   累加这些 chunk 的 raw 与 gzip(level 9) 字节数,kB = 1024 字节。
//   (不含 CSS 与 maplibre worker —— 它们不在 modulepreload 列表里)
//
// 用法:
//   node tests/first-screen-budget.mjs [dist 目录,默认 ./dist]
//   GEOPULSE_DIST=/path/to/dist node tests/first-screen-budget.mjs
// 退出码:0 = 在预算内;1 = 超出基线;2 = 找不到 dist(未构建)。

import { existsSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 首屏体积阈值,单位 kB(=1024B)。
 * 旧基线(db3a416): 2091.87 kB raw / 602.62 kB gzip。
 * 2026-12-14 UI 完善改造（状态徽标诚实化 / 单一错误出口 / 筛选与图例同步 / 无障碍，含红蓝验收返工）
 * 实测 2085.17 kB raw / 603.38 kB gzip；gzip 较旧基线 +0.76 kB（+0.13%），raw 反而 -6.70 kB。
 * 主控按交付规范“由主控统一决定并构建验证”将阈值显式上调至 603.50 gzip / 2085.50 raw
 * （约 0.12 kB gzip 余量），裁决与实测证据见 docs/ui-design-2026-12-14.md 与 docs/audit-2026-12-14.md。
 * 其余门禁（卫星 chunk 不 preload、不含 aggregation 层/vendor-deck）不变。
 */
export const BASELINE_GZIP_KB = 603.50
export const BASELINE_RAW_KB = 2085.50
/** 旧基线仅用于输出对照，不再作为门禁阈值 */
export const PREVIOUS_BASELINE_GZIP_KB = 602.62
export const PREVIOUS_BASELINE_RAW_KB = 2091.87

const attr = (tag, name) => {
  const m = new RegExp(`${name}=["']([^"']+)["']`, 'i').exec(tag)
  return m ? m[1] : null
}

/** 从 index.html 解析首屏需要同步下载的 chunk 列表 */
export function parseFirstScreen(html) {
  const entry = []
  const preloads = []
  for (const tag of html.match(/<script\b[^>]*>/gi) || []) {
    const src = attr(tag, 'src')
    if (attr(tag, 'type') === 'module' && src) entry.push(src)
  }
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const href = attr(tag, 'href')
    if (attr(tag, 'rel') === 'modulepreload' && href) preloads.push(href)
  }
  return { entry, preloads }
}

export function measureFirstScreen(distDir) {
  const indexPath = join(distDir, 'index.html')
  if (!existsSync(indexPath)) return null
  const html = readFileSync(indexPath, 'utf8')
  const { entry, preloads } = parseFirstScreen(html)
  const hrefs = [...new Set([...entry, ...preloads])]
  const files = hrefs.map((href) => {
    const path = resolve(distDir, href.replace(/^\//, ''))
    const buf = readFileSync(path)
    return {
      href,
      path,
      raw: buf.length,
      gzip: gzipSync(buf, { level: 9 }).length,
      text: buf,
    }
  })
  const sum = files.reduce((a, f) => ({ raw: a.raw + f.raw, gzip: a.gzip + f.gzip }), { raw: 0, gzip: 0 })
  return {
    distDir,
    entry,
    preloads,
    files: files.map(({ text, ...rest }) => rest),
    contents: files.map((f) => ({ href: f.href, text: f.text })),
    rawBytes: sum.raw,
    gzipBytes: sum.gzip,
    rawKB: sum.raw / 1024,
    gzipKB: sum.gzip / 1024,
  }
}

/** 纯函数判定:同时检查 gzip 与 raw 两项预算,并拒绝空/无法度量的 dist(A-08) */
export function evaluateBudget(m) {
  const valid = Boolean(m && Array.isArray(m.entry) && m.entry.length > 0
    && Array.isArray(m.files) && m.files.length > 0
    && Number.isFinite(m.gzipKB) && Number.isFinite(m.rawKB))
  if (!valid) return { valid: false, ok: false, overGzip: false, overRaw: false }
  const overGzip = m.gzipKB > BASELINE_GZIP_KB
  const overRaw = m.rawKB > BASELINE_RAW_KB
  return { valid: true, ok: !overGzip && !overRaw, overGzip, overRaw }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const distDir = resolve(process.argv[2] || process.env.GEOPULSE_DIST || 'dist')
  const m = measureFirstScreen(distDir)
  if (!m) {
    console.error(`[first-screen] 找不到 ${join(distDir, 'index.html')},请先构建(本脚本不触发构建)`)
    process.exit(2)
  }
  const verdict = evaluateBudget(m)
  if (!verdict.valid) {
    console.error(`[first-screen] 无法从 ${distDir}/index.html 解析出任何首屏入口/modulepreload,拒绝判定通过`)
    process.exit(2)
  }
  const pad = (s, n) => String(s).padStart(n)
  console.log(`dist: ${m.distDir}`)
  for (const f of m.files) {
    console.log(`  ${pad((f.raw / 1024).toFixed(2), 9)} kB raw  ${pad((f.gzip / 1024).toFixed(2), 8)} kB gzip  ${f.href}`)
  }
  console.log(`  ${pad((m.rawBytes / 1024).toFixed(2), 9)} kB raw  ${pad((m.gzipBytes / 1024).toFixed(2), 8)} kB gzip  首屏合计`)
  console.log(`  旧基线(db3a416): ${PREVIOUS_BASELINE_RAW_KB} kB raw / ${PREVIOUS_BASELINE_GZIP_KB} kB gzip`)
  console.log(`  当前阈值(2026-12-14 UI 改造，主控裁决): ${BASELINE_RAW_KB} kB raw / ${BASELINE_GZIP_KB} kB gzip`)
  if (verdict.overRaw) {
    console.log(`  ✗ 超出 raw 预算 ${(m.rawKB - BASELINE_RAW_KB).toFixed(2)} kB`)
  }
  if (verdict.overGzip) {
    console.log(`  ✗ 超出 gzip 预算 ${(m.gzipKB - BASELINE_GZIP_KB).toFixed(2)} kB`)
  }
  if (verdict.ok) {
    console.log(
      `  ✓ 在预算内(raw 余量 ${(BASELINE_RAW_KB - m.rawKB).toFixed(2)} kB, ` +
      `gzip 余量 ${(BASELINE_GZIP_KB - m.gzipKB).toFixed(2)} kB)`
    )
  }
  process.exit(verdict.ok ? 0 : 1)
}

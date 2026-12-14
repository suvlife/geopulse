import { describe, it, expect, afterAll } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  measureFirstScreen, evaluateBudget,
  BASELINE_GZIP_KB, BASELINE_RAW_KB,
} from './first-screen-budget.mjs'

// 首屏体积回归门禁:只解析"已经构建好的 dist",绝不触发构建
// (共享工作树的 npm run build 会跑 prebuild 改写 public/data,由组长统一执行)。
//
// 运行方式:
//   1) 组长构建后:            npx vitest run tests/first-screen-budget.test.js
//   2) 指向任意已构建目录:    GEOPULSE_DIST=$PWD/dist npx vitest run tests/first-screen-budget.test.js
//   3) 纯脚本(带退出码):     node tests/first-screen-budget.mjs [dist 目录]
// 没有 dist 时:本地仍跳过并提示;CI(CI/GITHUB_ACTIONS 为真)必须失败(A-08,
// 防止流水线在未构建时就以零断言"通过"体积门禁)。

const distDir = process.env.GEOPULSE_DIST || fileURLToPath(new URL('../dist', import.meta.url))
const measured = existsSync(`${distDir}/index.html`) ? measureFirstScreen(distDir) : null
const isCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS)

if (!measured) {
  console.warn(
    `[first-screen] 未找到 ${distDir}/index.html —— 本门禁只解析已有 dist,不触发构建。` +
    (isCI ? 'CI 环境下将判定失败(见 A-08)。' : '本地跳过;请先构建,或用 GEOPULSE_DIST 指向已构建目录。')
  )
} else {
  console.log(
    `[first-screen] ${measured.distDir}: ${measured.rawKB.toFixed(2)} kB raw / ` +
    `${measured.gzipKB.toFixed(2)} kB gzip(预算 ${BASELINE_RAW_KB} kB raw / ${BASELINE_GZIP_KB} kB gzip)`
  )
}

// CI 缺 dist 时使用普通 describe(首条断言 measured 非空 → 失败,不会静默跳过)
const maybe = measured || isCI ? describe : describe.skip

maybe('首屏体积门禁(解析已有 dist)', () => {
  it('dist 存在且可度量(CI 缺 dist 必须失败,不允许零断言通过)', () => {
    expect(
      measured,
      `缺少 ${distDir}/index.html:请先执行 npx vite build 再跑首屏预算门禁`
    ).toBeTruthy()
  })

  it('首屏 gzip 不高于 2026-12-14 UI 改造后基线 603.50 kB（db3a416 为 602.62 kB）', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    expect(measured.gzipKB).toBeLessThanOrEqual(BASELINE_GZIP_KB)
  })

  it('首屏 raw 不高于 2085.50 kB 预算', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    expect(measured.rawKB).toBeLessThanOrEqual(BASELINE_RAW_KB)
  })

  it('卫星地球 chunk 没有被 modulepreload 拉回首屏', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    const hit = measured.files.filter((f) => /SatelliteGlobe/.test(f.href))
    expect(hit).toEqual([])
  })

  it('首屏 chunk 不含 @deck.gl/aggregation-layers(AggregationLayer 标记)', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    // deck 聚合层基类的 layerName 只在 aggregation-layers 真被打进该 chunk 时出现;
    // 本仓自己的 LazyHeatmapLayer 不会产生这个字符串
    const hit = measured.contents.filter((c) => c.text.includes('AggregationLayer')).map((c) => c.href)
    expect(hit).toEqual([])
  })

  it('首屏不含 vendor-deck chunk(manualChunks 未钉住 @deck.gl/*)', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    // 钉住 @deck.gl/* 会把仅懒加载块需要的 deck 代码提升回首屏(实测 +41.73 kB raw)
    const hit = measured.files.filter((f) => /vendor-deck/.test(f.href))
    expect(hit).toEqual([])
  })

  it('解析结果非空(防止口径被改坏后静默通过)', () => {
    expect(measured).toBeTruthy()
    if (!measured) return
    expect(measured.entry.length).toBeGreaterThan(0)
    expect(measured.files.length).toBeGreaterThan(0)
  })
})

describe('首屏预算阈值与判定口径(A-08,不得上调阈值)', () => {
  it('预算阈值锁定在 603.50 kB gzip / 2085.50 kB raw', () => {
    expect(BASELINE_GZIP_KB).toBe(603.50)
    expect(BASELINE_RAW_KB).toBe(2085.50)
  })

  it('evaluateBudget 同时检查 gzip 与 raw,拒绝空入口', () => {
    expect(evaluateBudget({ entry: ['/a.js'], files: [{ href: '/a.js' }], gzipKB: 100, rawKB: 100 }).ok).toBe(true)
    const gzipOver = evaluateBudget({ entry: ['/a.js'], files: [{}], gzipKB: 603.51, rawKB: 100 })
    expect(gzipOver.ok).toBe(false)
    expect(gzipOver.overGzip).toBe(true)
    expect(gzipOver.overRaw).toBe(false)
    const rawOver = evaluateBudget({ entry: ['/a.js'], files: [{}], gzipKB: 100, rawKB: 2085.51 })
    expect(rawOver.ok).toBe(false)
    expect(rawOver.overRaw).toBe(true)
    expect(rawOver.overGzip).toBe(false)
    for (const bad of [null, {}, { entry: [], files: [], gzipKB: 0, rawKB: 0 },
      { entry: ['/a.js'], files: [], gzipKB: 0, rawKB: 0 }]) {
      const v = evaluateBudget(bad)
      expect(v.valid).toBe(false)
      expect(v.ok).toBe(false)
    }
  })
})

describe('首屏预算 CLI 退出码(子进程实测)', () => {
  const script = fileURLToPath(new URL('./first-screen-budget.mjs', import.meta.url))
  const dirs = []
  const makeDist = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-budget-'))
    dirs.push(dir)
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content)
    }
    return dir
  }
  const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  it('dist 不存在时退出码 2(CI 可据此 fail)', () => {
    const dir = join(tmpdir(), `gp-budget-missing-${Date.now()}-${Math.random()}`)
    const r = run(dir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('找不到')
  })

  it('index.html 存在但没有任何首屏入口时退出码 2(不得零字节通过)', () => {
    const dir = makeDist({ 'index.html': '<html><body></body></html>' })
    const r = run(dir)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('无法从')
  })

  it('在预算内时退出码 0,并报告 raw/gzip 余量', () => {
    const dir = makeDist({
      'index.html': '<script type="module" src="/assets/app.js"></script>',
      'assets/app.js': 'console.log(1)\n',
    })
    const r = run(dir)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('在预算内')
  })

  it('仅 raw 超预算(可高度压缩)时退出码 1,不得只看 gzip', () => {
    const dir = makeDist({
      'index.html': '<script type="module" src="/assets/app.js"></script>',
      'assets/app.js': 'a'.repeat(2_200_000),
    })
    const m = measureFirstScreen(dir)
    expect(m.gzipKB).toBeLessThan(BASELINE_GZIP_KB)
    expect(m.rawKB).toBeGreaterThan(BASELINE_RAW_KB)
    const r = run(dir)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('超出 raw 预算')
  })

  it('仅 gzip 超预算时退出码 1', () => {
    const dir = makeDist({
      'index.html': '<script type="module" src="/assets/app.js"></script>',
      // 随机字节几乎不可压缩:raw ≈ 680 kB(<2085.50),gzip ≈ 680 kB(>603.50)
      'assets/app.js': randomBytes(680_000),
    })
    const m = measureFirstScreen(dir)
    expect(m.rawKB).toBeLessThan(BASELINE_RAW_KB)
    expect(m.gzipKB).toBeGreaterThan(BASELINE_GZIP_KB)
    const r = run(dir)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('超出 gzip 预算')
  })
})

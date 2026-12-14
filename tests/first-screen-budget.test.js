import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { measureFirstScreen, BASELINE_GZIP_KB } from './first-screen-budget.mjs'

// 首屏体积回归门禁:只解析"已经构建好的 dist",绝不触发构建
// (共享工作树的 npm run build 会跑 prebuild 改写 public/data,由组长统一执行)。
//
// 运行方式:
//   1) 组长构建后:            npx vitest run tests/first-screen-budget.test.js
//   2) 指向任意已构建目录:    GEOPULSE_DIST=/tmp/gp-d/dist npx vitest run tests/first-screen-budget.test.js
//   3) 纯脚本(带退出码):     node tests/first-screen-budget.mjs [dist 目录]
// 没有 dist 时整组 skip(不伪造通过),并在控制台提示。

const distDir = process.env.GEOPULSE_DIST || fileURLToPath(new URL('../dist', import.meta.url))
const measured = existsSync(`${distDir}/index.html`) ? measureFirstScreen(distDir) : null

if (!measured) {
  console.warn(
    `[first-screen] 未找到 ${distDir}/index.html —— 本门禁只解析已有 dist,不触发构建。` +
    '请先构建,或用 GEOPULSE_DIST 指向已构建目录。'
  )
} else {
  console.log(
    `[first-screen] ${measured.distDir}: ${measured.rawKB.toFixed(2)} kB raw / ` +
    `${measured.gzipKB.toFixed(2)} kB gzip(基线 ${BASELINE_GZIP_KB} kB gzip)`
  )
}

const maybe = measured ? describe : describe.skip

maybe('首屏体积门禁(解析已有 dist)', () => {
  it('首屏 gzip 不高于 2026-12-14 UI 改造后基线 603.50 kB（db3a416 为 602.62 kB）', () => {
    expect(measured.gzipKB).toBeLessThanOrEqual(BASELINE_GZIP_KB)
  })

  it('卫星地球 chunk 没有被 modulepreload 拉回首屏', () => {
    const hit = measured.files.filter((f) => /SatelliteGlobe/.test(f.href))
    expect(hit).toEqual([])
  })

  it('首屏 chunk 不含 @deck.gl/aggregation-layers(AggregationLayer 标记)', () => {
    // deck 聚合层基类的 layerName 只在 aggregation-layers 真被打进该 chunk 时出现;
    // 本仓自己的 LazyHeatmapLayer 不会产生这个字符串
    const hit = measured.contents.filter((c) => c.text.includes('AggregationLayer')).map((c) => c.href)
    expect(hit).toEqual([])
  })

  it('首屏不含 vendor-deck chunk(manualChunks 未钉住 @deck.gl/*)', () => {
    // 钉住 @deck.gl/* 会把仅懒加载块需要的 deck 代码提升回首屏(实测 +41.73 kB raw)
    const hit = measured.files.filter((f) => /vendor-deck/.test(f.href))
    expect(hit).toEqual([])
  })

  it('解析结果非空(防止口径被改坏后静默通过)', () => {
    expect(measured.entry.length).toBeGreaterThan(0)
    expect(measured.files.length).toBeGreaterThan(0)
  })
})

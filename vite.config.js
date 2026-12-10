import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

// 只钉住"与懒加载边界完全无关"的三组重依赖,让它们的哈希长期稳定:
//   react / react-dom / scheduler、maplibre-gl、satellite.js
//
// 为什么不再钉 @deck.gl/*(第三轮实测修正):
// 组长用受控 A/B(git archive,真实 vite build,首屏 = entry + 全部 modulepreload,
// gzip level 9)测得:钉住 @deck.gl/* 的变体 b 首屏 2099.24/604.08 kB,
// 而不钉 @deck.gl/* 的变体 d 只有 2057.51/594.33 kB —— 少 41.73 raw / 9.75 gzip。
// 原因是 Rollup 会把"仅懒加载块需要的 deck 代码"并进已存在的 vendor-deck chunk,
// 于是热力图/卫星地球的懒加载代码被提升回首屏(vendor-deck 比不钉时多 11.03 kB)。
// deck 代码留在 entry chunk 里,懒加载块才能真正只含自己那部分。
const VENDOR_CHUNKS = new Map([
  ['react', 'vendor-react'],
  ['react-dom', 'vendor-react'],
  ['scheduler', 'vendor-react'],
  ['maplibre-gl', 'vendor-maplibre'],
  ['satellite.js', 'vendor-satellite'],
])

function manualChunks(id) {
  if (!id.includes('node_modules')) return
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(id)
  if (!m) return
  return VENDOR_CHUNKS.get(m[1])
}

export default defineConfig({
  plugins: [react()],
  server: { port: 5188 },
  resolve: {
    alias: {
      // satellite.js 的 wasm 构建(含 top-level await/Node API)会破坏浏览器打包,
      // 强制使用纯 JS 实现:屏蔽 wasm worker 动态导入
      '#wasm-single-thread': path.resolve(__dirname, 'src/utils/satellite-wasm-stub.js'),
      '#wasm-multi-thread': path.resolve(__dirname, 'src/utils/satellite-wasm-stub.js'),
    },
  },
  optimizeDeps: {
    exclude: ['satellite.js'],
  },
  build: {
    commonjsOptions: {
      // 卫星模块内部包含动态 wasm worker 分支,忽略即可
      ignore: ['node:*', 'node:module', 'node:worker_threads'],
    },
    rollupOptions: {
      output: { manualChunks },
    },
  },
})

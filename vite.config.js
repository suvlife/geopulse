import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

// 只把"首屏必需、且不会牵连懒加载边界"的重依赖拆成稳定 vendor chunk。
// 收益:哈希稳定(业务代码改动不会让 vendor 缓存失效)+ 并行下载;
// 代价:多几个请求,所以不对全量 node_modules 分组。
//
// 关键约束:@deck.gl/geo-layers(只有卫星地球用)与 @deck.gl/aggregation-layers
// (只有地震热力图用)故意不写进这张表 —— 一旦强行并进 vendor chunk,
// SatelliteGlobeLazy 的动态 import 会被整包拉回首屏,懒加载等于白做。
const VENDOR_CHUNKS = new Map([
  ['react', 'vendor-react'],
  ['react-dom', 'vendor-react'],
  ['scheduler', 'vendor-react'],
  ['maplibre-gl', 'vendor-maplibre'],
  ['satellite.js', 'vendor-satellite'],
  ['@deck.gl/core', 'vendor-deck'],
  ['@deck.gl/layers', 'vendor-deck'],
  ['@deck.gl/mapbox', 'vendor-deck'],
  ['@deck.gl/extensions', 'vendor-deck'],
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

// 子进程用的 fetch 桩:由 GEOPULSE_FETCH_STUB 指向的 JSON 配置驱动,
// 每次调用把 URL 追加到 GEOPULSE_FETCH_LOG(用于断言重试次数)。
import { readFileSync, appendFileSync } from 'node:fs'

const cfg = JSON.parse(readFileSync(process.env.GEOPULSE_FETCH_STUB, 'utf8'))

if (typeof cfg.now === 'number') {
  // 只固定 Date.now(),new Date() 仍可用(脚本用 new Date(epoch).toISOString())
  Date.now = () => cfg.now
}

const headersFor = (route) => {
  const h = { 'content-type': route.contentType || 'text/plain; charset=utf-8' }
  return { get: (k) => h[String(k).toLowerCase()] ?? null }
}

globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (process.env.GEOPULSE_FETCH_LOG) appendFileSync(process.env.GEOPULSE_FETCH_LOG, u + '\n')
  const route = (cfg.routes || []).find((r) => u.includes(r.match))
  if (!route) throw new Error(`unexpected fetch: ${u}`)
  if (route.error) throw new Error(route.error)
  if (route.delayMs) await new Promise((r) => setTimeout(r, route.delayMs))
  const status = route.status ?? 200
  const body = route.body ?? ''
  return {
    url: u,
    status,
    ok: status >= 200 && status < 300,
    headers: headersFor(route),
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  }
}

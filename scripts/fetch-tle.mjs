// 构建/开发前抓取 TLE 与 SATCAT 快照到 public/data/
// CelesTrak 的 gp.php 对高频 Origin 请求会 403/超时,快照方案:构建时拉取一次,
// 随静态站分发,用户零 CORS 零限流。CI 每 6 小时重建一次(见 deploy.yml schedule)。
//
// TLE 的抓取/校验/分级/落盘逻辑全部在 scripts/tle-snapshot.mjs(可注入时钟/fetch/fs,
// 有离线确定性测试);本文件只负责注入真实依赖并保留 SATCAT 的既有行为。
//
// 新鲜度按 TLE 自身的纪元判断,不看文件 mtime:CI checkout 会把每个文件 mtime
// 设为当前时间,只看 mtime 会永远跳过下载,导致线上长期使用几个月前的过期 TLE。
// 参考纪元用稳健统计量(p99),不用 max —— 见 tle-snapshot.mjs 顶部说明。
import { writeFileSync, readFileSync, mkdirSync, existsSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTleSnapshot, POLICY, UA } from './tle-snapshot.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'public', 'data')
mkdirSync(outDir, { recursive: true })

const fs = { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync }
const fetchImpl = async (url, { timeoutMs, headers }) =>
  fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers })

const result = await runTleSnapshot({
  now: Date.now,
  fetchImpl,
  fs,
  outDir,
  policy: POLICY,
  log: console,
})
if (result.exitCode) process.exitCode = result.exitCode

// ── SATCAT(行为保持不变:无逐行纪元,只能按时间判断)──
async function fetchText(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(60000),
    headers: { 'User-Agent': UA },
  })
  const text = await res.text()
  return { res, text }
}

async function fetchSatcat() {
  const dest = join(outDir, 'satcat.csv')
  // CI 里 checkout 会把 mtime 重置为当前时间,按 mtime 判断会永远"仍新鲜"。
  // 所以 CI 的每次定时构建都直接重抓(单文件约 2.6MB)
  if (!process.env.CI && existsSync(dest) && Date.now() - statSync(dest).mtimeMs < 24 * 3600e3) {
    console.log('✓ satcat.csv 快照仍新鲜,跳过')
    return
  }
  try {
    const { res, text } = await fetchText('https://celestrak.org/pub/satcat.csv')
    if (!res.ok) throw new Error(`${res.status}`)
    if (text.length < 1e6) throw new Error(`content too small: ${text.length}`)
    writeFileSync(dest, text)
    console.log(`✓ satcat.csv 已更新 (${(text.length / 1024 / 1024).toFixed(1)}MB)`)
  } catch (e) {
    if (existsSync(dest)) {
      console.warn(`⚠ satcat.csv 拉取失败(${e.message}),使用已有快照`)
    } else {
      console.error(`✗ satcat.csv 拉取失败且无快照:${e.message}`)
      process.exitCode = 1
    }
  }
}

await fetchSatcat()

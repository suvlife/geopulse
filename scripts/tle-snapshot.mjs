// TLE 快照的抓取 / 校验 / 落盘逻辑。
// 时钟、fetch、文件系统全部可注入 → 离线确定性测试(tests/tle-snapshot.test.js、tests/tle-script-cli.test.js)。
//
// 故障背景(实测证据):
//   1) CelesTrak active 组含个别纪元明显超前的记录(NORAD 25867 "CXO",
//      线上快照里比全组 p99 超前 16.7h,仓库快照里超前 38.8h)。
//      旧实现用 max(纪元) 判定,单条离群记录即可让整份快照被判"纪元位于未来"而硬失败,
//      也能让过期数周的快照被误判"仍新鲜"而永远跳过下载。
//   2) CelesTrak 对同一出口 IP 的重复下载返回 403 去重提示;
//      旧实现在本地快照过期时把它当致命错误 → prebuild 失败 → 整站无法部署。
//   3) 任何"以 '1 ' 开头的垃圾行"都可能被宽松解析成荒谬纪元。
//
// 现在的策略:
//   - 参考纪元用稳健统计量(p99:跳过最大的 max(1,1%) 个值),max 只做展示;
//   - 单条严重未来记录(>now+24h)隔离剔除并写入元数据,绝不静默接受;
//   - 主体(中位数)整体超前 → 判定为时钟偏差/上游错乱,整份拒绝且不覆盖旧快照;
//   - 未来记录占比 >1% → 视为上游数据损坏,整份拒绝;
//   - 过期但可辨认的快照保留并诚实标注 stale/expired,不再阻塞构建;
//   - 超过 180 天(SGP4 已无意义)且无法刷新 → 拒绝构建;
//   - 有限重试(仅网络/超时/5xx/429),去重 403 不重试;写入一律临时文件 + rename 原子替换。
import { join } from 'node:path'
import { TLE_POLICY, parseTleLine1, summarizeEpochs, classifyTle, isSevereFuture } from '../src/hooks/tleStats.js'

export const POLICY = {
  ...TLE_POLICY,
  MIN_RECORDS: 1000,
  MAX_FUTURE_RATIO: 0.01,
  MAX_MALFORMED_RATIO: 0.05,
  FETCH_TIMEOUT_MS: 60000,
  MAX_ATTEMPTS: 2,
  RETRY_DELAY_MS: 2000,
}

export const ACTIVE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle'
// CelesTrak 要求可识别的 UA;伪装浏览器 UA 会被视为规避限流
export const UA = 'GeoPulse/1.0 (satellite tracker; +https://geopulse.guofeng.me)'
export const DEDUP_RE = /has not updated|too many requests/i

// 解析 3LE:只接受"严格合法"的第 1 行(列宽/字段形状/纪元范围/校验和),
// 其余以 '1 ' 开头的行计入 malformed,绝不产生纪元。
export function parseTleRecords(text) {
  const rawLines = String(text).split('\n')
  const lines = rawLines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const records = []
  let malformed = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('1 ')) continue
    const parsed = parseTleLine1(line)
    if (!parsed) { malformed++; continue }
    const next = lines[i + 1] || ''
    if (!next.startsWith('2 ')) { malformed++; continue }
    const prev = i > 0 ? lines[i - 1] : ''
    const hasName = prev.trim() !== '' && !prev.startsWith('1 ') && !prev.startsWith('2 ')
    records.push({
      satnum: parsed.satnum,
      epochMs: parsed.epochMs,
      name: hasName ? prev.trim() : '',
      nameIndex: hasName ? i - 1 : null,
      l1Index: i,
      l2Index: i + 1,
    })
  }
  return { rawLines, records, malformed }
}

// 分析一份快照文本:严重未来记录单独列出,统计量只基于"保留记录"
export function analyzeSnapshot(text, nowMs, policy = POLICY) {
  const { rawLines, records, malformed } = parseTleRecords(text)
  const severe = records.filter((r) => isSevereFuture(r.epochMs, nowMs, policy))
  const kept = records.filter((r) => !isSevereFuture(r.epochMs, nowMs, policy))
  const summary = summarizeEpochs(kept.map((r) => r.epochMs))
  const classification = classifyTle({ summary, now: nowMs, policy })
  const total = records.length + malformed
  return {
    rawLines,
    records,
    malformed,
    severe,
    kept,
    summary,
    classification,
    malformedRatio: total ? malformed / total : 1,
    futureRatio: records.length ? severe.length / records.length : 0,
  }
}

// 校验:返回 { ok, reason, detail };reason 为稳定原因码
export function validateSnapshot(analysis, policy = POLICY) {
  if (analysis.records.length < policy.MIN_RECORDS) {
    return { ok: false, reason: 'corrupt', detail: `记录数过少:${analysis.records.length}` }
  }
  if (analysis.malformedRatio > policy.MAX_MALFORMED_RATIO) {
    return { ok: false, reason: 'corrupt', detail: `格式损坏行占比 ${(analysis.malformedRatio * 100).toFixed(1)}%` }
  }
  if (analysis.futureRatio > policy.MAX_FUTURE_RATIO) {
    return {
      ok: false,
      reason: 'too-many-future',
      detail: `未来纪元记录 ${analysis.severe.length}/${analysis.records.length}`,
    }
  }
  const cls = analysis.classification
  if (!cls.usable) {
    if (cls.reasons.includes('clock-skew') || cls.reasons.includes('future-reference')) {
      return { ok: false, reason: 'future-systemic', detail: `主体纪元超前 ${(cls.clockSkewMs / 3600e3).toFixed(1)} 小时` }
    }
    if (cls.reasons.includes('snapshot-too-old')) {
      return { ok: false, reason: 'too-old', detail: `纪元已过期 ${(cls.ageMs / 86400e3).toFixed(1)} 天` }
    }
    return { ok: false, reason: 'corrupt', detail: cls.reasons.join(',') || 'unknown' }
  }
  return { ok: true, reason: null, detail: '' }
}

// 剔除严重未来记录的整块三行(名称行 + 第 1 行 + 第 2 行),其余字节原样保留
export function quarantineText(analysis) {
  if (!analysis.severe.length) return null
  const drop = new Set()
  for (const r of analysis.severe) {
    drop.add(r.l1Index)
    drop.add(r.l2Index)
    if (r.nameIndex != null) drop.add(r.nameIndex)
  }
  return analysis.rawLines.filter((_, i) => !drop.has(i)).join('\n')
}

const iso = (ms) => new Date(ms).toISOString()

export function buildMeta({ nowMs, source, analysis, reasons, upstream }) {
  const cls = analysis.classification
  return {
    schema: 1,
    generatedAt: iso(nowMs),
    source,
    status: cls.status,
    degraded: reasons.length > 0 || cls.status !== 'fresh',
    degradedReasons: reasons,
    records: analysis.kept.length,
    referenceEpochMs: cls.referenceEpochMs,
    referenceEpoch: iso(cls.referenceEpochMs),
    epoch: {
      medianMs: analysis.summary.medianMs,
      p99Ms: analysis.summary.p99Ms,
      maxMs: analysis.summary.maxMs,
      median: iso(analysis.summary.medianMs),
      p99: iso(analysis.summary.p99Ms),
      max: iso(analysis.summary.maxMs),
    },
    ageMs: cls.ageMs,
    // 只记录"数据比时钟超前"(真实时钟偏差);数据落后属于陈旧,由 ageMs/status 表达,
    // 负值会让消费方误读成时钟偏差
    clockSkewMs: Math.max(0, cls.clockSkewMs),
    malformedLines: analysis.malformed,
    quarantined: analysis.severe.map((r) => ({
      satnum: r.satnum,
      name: r.name,
      epochMs: r.epochMs,
      epoch: iso(r.epochMs),
      aheadMs: r.epochMs - nowMs,
    })),
    upstream,
  }
}

export const fmtAge = (ms) => {
  if (ms < 0) return `纪元超前 ${(Math.abs(ms) / 3600e3).toFixed(1)} 小时`
  if (ms < 86400e3) return `${(ms / 3600e3).toFixed(1)} 小时前`
  return `${(ms / 86400e3).toFixed(1)} 天前`
}

function writeAtomic(fs, dest, text) {
  const tmp = `${dest}.tmp`
  fs.writeFileSync(tmp, text)
  try {
    fs.renameSync(tmp, dest)
  } catch (e) {
    try { fs.unlinkSync?.(tmp) } catch { /* 清理失败不影响主流程 */ }
    throw e
  }
}

const writeJson = (fs, dest, obj) => writeAtomic(fs, dest, `${JSON.stringify(obj, null, 2)}\n`)

// 有限重试:仅网络错误 / 超时 / 5xx / 429 重试;去重 403 与其他 4xx 不重试
export async function fetchUpstream({ url, policy = POLICY, fetchImpl, sleep }) {
  let lastDetail = ''
  for (let attempt = 1; attempt <= policy.MAX_ATTEMPTS; attempt++) {
    let res
    try {
      res = await fetchImpl(url, { timeoutMs: policy.FETCH_TIMEOUT_MS, headers: { 'User-Agent': UA }, attempt })
    } catch (e) {
      const msg = String(e?.message || e)
      const isTimeout = /timeout|abort/i.test(`${e?.name || ''} ${msg}`)
      lastDetail = msg
      if (attempt < policy.MAX_ATTEMPTS) { await sleep(policy.RETRY_DELAY_MS); continue }
      return { ok: false, outcome: isTimeout ? 'timeout' : 'network-error', status: null, attempts: attempt, detail: msg }
    }
    let text = ''
    try {
      text = await res.text()
    } catch (e) {
      lastDetail = String(e?.message || e)
      if (attempt < policy.MAX_ATTEMPTS) { await sleep(policy.RETRY_DELAY_MS); continue }
      return { ok: false, outcome: 'network-error', status: res.status ?? null, attempts: attempt, detail: lastDetail }
    }
    if (res.status === 403 && DEDUP_RE.test(text)) {
      return { ok: false, outcome: 'dedup', status: 403, attempts: attempt, detail: text.trim().slice(0, 160) }
    }
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 429
      if (retryable && attempt < policy.MAX_ATTEMPTS) { await sleep(policy.RETRY_DELAY_MS); continue }
      return { ok: false, outcome: 'http-error', status: res.status, attempts: attempt, detail: `upstream ${res.status}` }
    }
    return { ok: true, text, status: res.status, attempts: attempt, outcome: 'ok', detail: '' }
  }
  return { ok: false, outcome: 'network-error', status: null, attempts: policy.MAX_ATTEMPTS, detail: lastDetail }
}

// 主流程:返回 { exitCode, outcome, meta, attempts, wrote, reason }
export async function runTleSnapshot({
  now = Date.now,
  fetchImpl,
  fs,
  outDir,
  policy = POLICY,
  log = console,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  url = ACTIVE_URL,
  force = false,
}) {
  const dest = join(outDir, 'active.tle')
  const metaPath = join(outDir, 'tle-meta.json')

  const existingText = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null
  const existing = existingText != null ? analyzeSnapshot(existingText, now(), policy) : null
  const existingCheck = existing
    ? validateSnapshot(existing, policy)
    : { ok: false, reason: 'missing', detail: '无快照' }

  // 1) 已有快照仍新鲜 → 跳过下载(新鲜度按稳健参考纪元判断,不会被离群记录欺骗)
  if (existing && existingCheck.ok && !force && existing.classification.ageMs <= policy.FRESH_MS) {
    // 元数据必须与 generatedAt 同一时刻自洽:重新按 meta 时刻分析一次,
    // 否则 ageMs 会比 generatedAt - referenceEpochMs 早/晚一个抓取耗时
    const metaNow = now()
    const metaAnalysis = analyzeSnapshot(existingText, metaNow, policy)
    const meta = buildMeta({
      nowMs: metaNow,
      source: 'last-known-good',
      analysis: metaAnalysis,
      reasons: metaAnalysis.severe.length ? ['future-outliers-quarantined'] : [],
      upstream: { url, outcome: 'skipped', status: null, attempts: 0, detail: 'existing snapshot fresh' },
    })
    writeJson(fs, metaPath, meta)
    log.info?.(`✓ active.tle 纪元仍新鲜(${fmtAge(existing.classification.ageMs)}),跳过`)
    return { exitCode: 0, outcome: 'skipped-fresh', meta, attempts: 0, wrote: false, reason: null }
  }

  // 2) 抓取上游
  const up = await fetchUpstream({ url, policy, fetchImpl, sleep })
  const nowMs = now()
  let upstreamCode = `upstream-${up.outcome}`

  if (up.ok) {
    const analysis = analyzeSnapshot(up.text, nowMs, policy)
    const check = validateSnapshot(analysis, policy)
    if (check.ok) {
      const text = quarantineText(analysis) ?? up.text
      const reasons = analysis.severe.length ? ['future-outliers-quarantined'] : []
      writeAtomic(fs, dest, text)
      const meta = buildMeta({
        nowMs,
        source: 'celestrak',
        analysis,
        reasons,
        upstream: { url, outcome: 'ok', status: up.status, attempts: up.attempts, detail: '' },
      })
      writeJson(fs, metaPath, meta)
      log.info?.(`✓ active.tle 已更新:${analysis.kept.length} 条,参考纪元 ${iso(analysis.classification.referenceEpochMs)}(${fmtAge(analysis.classification.ageMs)})`)
      if (analysis.severe.length) {
        const sample = analysis.severe.slice(0, 3).map((r) => `${r.satnum}/${r.name || '?'}`).join(', ')
        log.warn?.(`⚠ 隔离 ${analysis.severe.length} 条严重未来纪元记录(${sample}),已剔除并写入 tle-meta.json`)
      }
      return {
        exitCode: 0,
        outcome: 'written',
        meta,
        attempts: up.attempts,
        wrote: true,
        quarantined: analysis.severe.length,
        reason: null,
      }
    }
    upstreamCode = `upstream-${check.reason}`
    log.error?.(`✗ 上游数据被拒(${upstreamCode}):${check.detail}`)
  } else {
    log.warn?.(`⚠ 上游不可用(${upstreamCode}):${up.detail}`)
  }

  const upstreamInfo = {
    url,
    outcome: up.ok ? 'rejected' : up.outcome,
    status: up.status ?? null,
    attempts: up.attempts,
    detail: up.detail || '',
  }

  // 3) 回退:保留最后已知良好快照(过期但可辨认 → 允许构建,元数据诚实标注降级)
  if (existing && existingCheck.ok) {
    // 同上:按 meta 时刻重新分析,保证 generatedAt / ageMs / status 自洽
    const metaAnalysis = analyzeSnapshot(existingText, nowMs, policy)
    const cls = metaAnalysis.classification
    const reasons = [upstreamCode, ...cls.reasons]
    if (metaAnalysis.severe.length) reasons.push('future-outliers-quarantined')
    const meta = buildMeta({ nowMs, source: 'last-known-good', analysis: metaAnalysis, reasons, upstream: upstreamInfo })
    writeJson(fs, metaPath, meta)
    log.warn?.(`⚠ 保留最后已知良好快照(${fmtAge(cls.ageMs)}),降级原因:${reasons.join(',')}`)
    return { exitCode: 0, outcome: 'kept-existing', meta, attempts: up.attempts, wrote: false, reason: upstreamCode }
  }

  // 4) 无可用快照 → 硬失败(绝不发布空/伪造数据)
  const why = existing ? `snapshot-${existingCheck.reason}` : 'no-snapshot'
  log.error?.(`✗ active.tle 不可用:${why};上游:${upstreamCode}`)
  return { exitCode: 1, outcome: 'failed', meta: null, attempts: up.attempts, wrote: false, reason: why }
}

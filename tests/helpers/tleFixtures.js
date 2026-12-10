// TLE 测试夹具:离线生成结构合法的 3LE(列宽/校验和与 CelesTrak 一致),
// 用于脚本、Worker、hooks 的确定性测试(不依赖任何外部网络)。

export const NOW = Date.UTC(2026, 11, 10, 12, 0, 0) // 2026-12-10T12:00:00Z
export const HOUR = 3600e3
export const DAY = 86400e3

// TLE 校验和:前 68 列里数字累加,'-' 记 1,其余记 0,取模 10
export function tleChecksum(line68) {
  let sum = 0
  for (const ch of line68) {
    if (ch >= '0' && ch <= '9') sum += Number(ch)
    else if (ch === '-') sum += 1
  }
  return String(sum % 10)
}

// 纪元 ms → 第 1 行第 19-32 列(YYDDD.DDDDDDDD)
export function epochFields(ms) {
  const d = new Date(ms)
  const year = d.getUTCFullYear()
  const start = Date.UTC(year, 0, 1)
  const doy = (ms - start) / DAY + 1
  return {
    yy: String(year % 100).padStart(2, '0'),
    day: doy.toFixed(8).padStart(12, ' '),
  }
}

// 生成一条 3LE 记录(返回 [name, line1, line2],均为不含行尾符的字符串)
export function makeTle({
  satnum,
  name,
  epochMs,
  intl = '99040B',
  inclination = 51.64,
  raan = 208.9163,
  ecc = '0004050',
  argp = 35.263,
  ma = 43.1225,
  mm = 15.4981571,
  rev = 1234,
  elnum = 999,
}) {
  const { yy, day } = epochFields(epochMs)
  const sat = String(satnum).padStart(5, '0')
  const l1 = '1 ' + sat + 'U ' + intl.padEnd(8, ' ') + ' ' + yy + day
    + ' ' + ' .00016717' + ' ' + ' 00000-0' + ' ' + ' 10270-3'
    + ' ' + '0' + ' ' + String(elnum).padStart(4, ' ')
  const l2 = '2 ' + sat + ' '
    + inclination.toFixed(4).padStart(8, ' ') + ' '
    + raan.toFixed(4).padStart(8, ' ') + ' '
    + ecc + ' '
    + argp.toFixed(4).padStart(8, ' ') + ' '
    + ma.toFixed(4).padStart(8, ' ') + ' '
    + mm.toFixed(8).padStart(11, ' ')
    + String(rev).padStart(5, ' ')
  if (l1.length !== 68 || l2.length !== 68) {
    throw new Error(`fixture 构造错误: l1=${l1.length} l2=${l2.length}`)
  }
  return [name.padEnd(24, ' '), l1 + tleChecksum(l1), l2 + tleChecksum(l2)]
}

// 生成一份星历文本。epochs: 每个记录的纪元 ms;eol 默认 CRLF(与 CelesTrak 一致)
export function buildCatalog(records, { eol = '\r\n', trailing = true } = {}) {
  const lines = []
  for (const r of records) {
    const [name, l1, l2] = makeTle(r)
    lines.push(name, l1, l2)
  }
  return lines.join(eol) + (trailing ? eol : '')
}

// 构造 count 条"主体健康"的星历:纪元分布在 [baseMs - spreadMs, baseMs]
export function bulkRecords({ count, baseMs, spreadMs = 6 * HOUR, satnumStart = 10000, namePrefix = 'SAT' }) {
  const out = []
  for (let i = 0; i < count; i++) {
    // 线性分布,保证中位数/p99 可预期
    const epochMs = baseMs - Math.round((spreadMs * i) / Math.max(1, count - 1))
    out.push({
      satnum: satnumStart + i,
      name: `${namePrefix}-${i}`,
      epochMs,
    })
  }
  return out
}

// 复刻线上真实离群记录:NORAD 25867 "CXO",纪元比主体超前数十小时
export const CXO_OUTLIER = {
  satnum: 25867,
  name: 'CXO',
  intl: '99040B',
  epochMs: NOW + 38 * HOUR,
}

export function catalogWithOutlier({ count = 1200, baseMs = NOW - 2 * HOUR, outlier = CXO_OUTLIER, eol = '\r\n' } = {}) {
  const records = bulkRecords({ count, baseMs })
  records.push(outlier)
  return buildCatalog(records, { eol })
}

// CelesTrak 去重 403 的真实文案
export const DEDUP_BODY = 'GP data has not updated since your last successful\n'
  + 'download of GROUP=active at 2026-12-10 11:32:30 UTC.\n'
  + 'Data is updated once every 2 hours.\n'

// 交互层 × 架构层 的 TLE 原因码契约(集成期锁定,防止两边各自维护名单后漂移)。
//
// 铁律(2026-12-13 修订,起因:线上长期误报「非实时 / 数据可信度降级」):
//   1) 只有架构侧 tleLoader.DEGRADING_REASONS 标记的「数据本身」问题才让 UI 降级;
//   2) 来源失败(Worker 失败 / stale 副本 / 上游超时 5xx / 退避)与离群记录隔离
//      只是提示性来源备注,绝不把整模块打成降级 —— 数据是否"非实时"只看星历年龄;
//   3) 纯时效码(snapshot-stale)交给"历史快照"态表达;快照过期(>7d)才算数据问题;
//   4) 未知原因码一律降级,绝不显示实时(看不懂 ≠ 没问题);
//   5) 架构新增的原因码必须有中文文案。
import { describe, it, expect } from 'vitest'
import { DEGRADING_REASONS, SOURCE_NOTE_REASONS } from '../src/hooks/tleLoader.js'
import { TLE_POLICY } from '../src/hooks/tleStats.js'
import { TLE_REASON_COPY, tleStatusCopy } from '../src/utils/interaction.js'

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const HOUR = 3600e3
const DAY = 86400e3
const base = {
  count: 16000,
  now: NOW,
  updatedAt: NOW - 3600e3,
  tleAge: 3600e3,
  tleStatus: 'fresh',
  tleSource: 'worker',
}

const ARCHITECTURE_CODES = [
  'worker-stale-copy',
  'worker-upstream-timeout',
  'worker-upstream-network',
  'worker-upstream-http',
  'worker-upstream-bad-body',
  'worker-upstream-dedup',
  'worker-cache-hit',
  'worker-backoff',
  'worker-source-snapshot',
  'worker-source-alt',
  'too-few-records',
]

// 只表达"数据旧"、不表达"数据不可信"的码:交给"历史快照"态,不得升级成降级
const STALENESS_CODES = ['snapshot-stale']

describe('降级名单只有一个事实来源(架构侧)', () => {
  it('DEGRADING_REASONS 里每个码都让 UI 降级且不得显示实时', () => {
    for (const code of DEGRADING_REASONS) {
      const s = tleStatusCopy({ ...base, degradedReasons: [code] })
      expect(s.code, code).toBe('degraded')
      expect(s.live, code).toBe(false)
      expect(s.badge, code).not.toBe('实时数据')
      expect(s.headline, code).not.toMatch(/^实时/)
    }
  })

  it('loader 的 degraded=true 也必然降级(即使没有任何原因码)', () => {
    const s = tleStatusCopy({ ...base, degraded: true })
    expect(s.code).toBe('degraded')
    expect(s.live).toBe(false)
  })

  it('DEGRADING_REASONS 里每个码都有中文文案(新增降级码必须同时补文案)', () => {
    for (const code of DEGRADING_REASONS) {
      expect(TLE_REASON_COPY[code], code).toBeTruthy()
      expect(TLE_REASON_COPY[code], code).toMatch(/[\u4e00-\u9fa5]/)
    }
  })

  it('DEGRADING_REASONS 只收"数据本身"的问题:来源失败与离群隔离一律不在其中', () => {
    for (const code of ['worker-failed', 'worker-unavailable', 'worker-upstream-http', 'worker-upstream-timeout',
      'worker-stale-copy', 'worker-backoff', 'future-outliers-quarantined', 'snapshot-stale']) {
      expect(DEGRADING_REASONS.has(code), code).toBe(false)
    }
    for (const code of ['clock-skew', 'future-reference', 'snapshot-expired', 'snapshot-too-old', 'meta-invalid', 'meta-mismatch']) {
      expect(DEGRADING_REASONS.has(code), code).toBe(true)
    }
  })
})

describe('来源备注不得降级(来源失败 ≠ 数据不可信)', () => {
  it('来源类原因码只记备注,UI 不得说成降级', () => {
    for (const code of SOURCE_NOTE_REASONS) {
      const s = tleStatusCopy({ ...base, sourceNotes: [code], degraded: false })
      expect(s.code, code).not.toBe('degraded')
    }
  })

  it('来源类原因码必须全部有中文文案(否则会被当成未知码而降级)', () => {
    for (const code of SOURCE_NOTE_REASONS) {
      expect(TLE_REASON_COPY[code], code).toBeTruthy()
      expect(TLE_REASON_COPY[code], code).toMatch(/[\u4e00-\u9fa5]/)
    }
  })

  it('纯时效码不得降级,交给"历史快照"态表达', () => {
    for (const code of STALENESS_CODES) {
      const s = tleStatusCopy({ ...base, tleStatus: 'stale', stale: true, degradedReasons: [code] })
      expect(s.code, code).not.toBe('degraded')
      expect(s.code, code).toBe('snapshot')
      expect(s.live, code).toBe(false)
    }
  })

  it('无任何原因码时保持实时', () => {
    const s = tleStatusCopy(base)
    expect(s.code).toBe('ready')
    expect(s.live).toBe(true)
  })
})

describe('未知原因码一律降级', () => {
  it('不认识的码不得进入文案,但状态必须降级且非实时', () => {
    const s = tleStatusCopy({ ...base, degradedReasons: ['brand-new-code'] })
    expect(s.unknown).toEqual(['brand-new-code'])
    expect(s.reasons).toEqual([])
    expect(s.code).toBe('degraded')
    expect(s.live).toBe(false)
    expect(s.badge).not.toBe('实时数据')
    expect(s.detail).toContain('未识别')
  })
})

describe('架构新增原因码的中文文案', () => {
  it('新增码全部有非空中文文案', () => {
    for (const code of ARCHITECTURE_CODES) {
      expect(TLE_REASON_COPY[code], code).toBeTruthy()
      expect(TLE_REASON_COPY[code], code).toMatch(/[\u4e00-\u9fa5]/)
    }
  })
})

// ── 新契约(必须长期锁定)────────────────────────────────────────────────
describe('降级语义与口径对齐', () => {
  it('① 数据新鲜(≤24h)+ Worker 失败 → 不降级、不标非实时,只出来源备注', () => {
    const s = tleStatusCopy({
      ...base,
      tleAge: 8 * HOUR,
      tleStatus: 'fresh',
      sourceNotes: ['worker-upstream-http', 'worker-failed'],
    })
    expect(s.code).toBe('ready')
    expect(s.live).toBe(true)
    expect(s.badge).toBe('实时数据')
    // 备注必须如实渲染出来(面板的 ul.gp-reason-list 承担)
    expect(s.reasons.map((r) => r.code)).toContain('worker-upstream-http')
    expect(s.lines.join('')).toContain('仍在使用')
  })

  it('① 后台刷新失败 + 数据仍在实时口径内:不得升级成「历史快照 · 更新失败」', () => {
    const s = tleStatusCopy({ ...base, tleAge: 8 * HOUR, tleStatus: 'fresh', refreshError: 'HTTP 502' })
    expect(s.code).toBe('ready')
    expect(s.live).toBe(true)
    expect(s.reasons.map((r) => r.code)).toContain('refresh-failed')
  })

  it('② 数据 >24h → 非实时(历史快照),不是降级', () => {
    const s = tleStatusCopy({
      ...base,
      tleAge: 30 * HOUR,
      tleStatus: 'stale',
      stale: true,
      tleWarn: true,
      degradedReasons: ['snapshot-stale'],
    })
    expect(s.code).toBe('snapshot')
    expect(s.live).toBe(false)
    expect(s.badge).not.toBe('实时数据')
  })

  it('③ 数据 >7d → 已过期,且属于数据本身的问题(必须降级)', () => {
    const s = tleStatusCopy({
      ...base,
      tleAge: 8 * DAY,
      tleStatus: 'expired',
      stale: true,
      tleWarn: true,
      tleExpired: true,
      degradedReasons: ['snapshot-expired'],
    })
    expect(s.code).toBe('degraded')
    expect(s.live).toBe(false)
    expect(s.headline).toContain('已过期')
    expect(s.badge).not.toBe('实时数据')
  })

  it('④ 离群隔离(2/15767)只作为次级说明,不得整模块降级', () => {
    const s = tleStatusCopy({
      ...base,
      degradedReasons: ['future-outliers-quarantined'],
      dropped: [{ norad: '25867' }, { norad: '25989' }],
    })
    expect(s.code).toBe('ready')
    expect(s.live).toBe(true)
    expect(s.lines.join('')).toContain('2 条')
  })

  it('⑤ 退避是来源备注:不得降级,且必须给出可读文案', () => {
    const s = tleStatusCopy({ ...base, sourceNotes: ['worker-backoff'] })
    expect(s.code).toBe('ready')
    expect(s.live).toBe(true)
    expect(s.lines.join('')).toContain('暂停自动重试')
  })

  it('数据已经非实时(>24h)+ 刷新通道也坏了 → 才升级为降级(旧数据 + 刷不动)', () => {
    // 与 tests/interaction.test.js 的既有锁定一致:旧快照 + worker-upstream-timeout → 降级且不实时。
    // 关键区别在于:同样两个原因码,数据在 24 小时内时绝不降级(见 ①)。
    const stale = { ...base, tleAge: 30 * HOUR, tleStatus: 'stale', stale: true, tleWarn: true }
    const s = tleStatusCopy({ ...stale, sourceNotes: ['worker-upstream-timeout'] })
    expect(s.code).toBe('degraded')
    expect(s.live).toBe(false)
    expect(s.badge).not.toBe('实时数据')
    // 仅"来源失败"、没有数据问题时,数据仍新鲜就不得降级
    expect(tleStatusCopy({ ...base, tleAge: 8 * HOUR, sourceNotes: ['worker-upstream-timeout'] }).code)
      .toBe('ready')
  })

  it('徽标口径的分界常量来自架构侧(24h / 7d),交互层不自带阈值', () => {
    expect(TLE_POLICY.WARN_MS).toBe(24 * HOUR)
    expect(TLE_POLICY.EXPIRE_MS).toBe(7 * DAY)
    // 刚好 24h 仍算实时,超过即非实时
    expect(tleStatusCopy({ ...base, tleAge: 24 * HOUR }).code).toBe('ready')
    expect(tleStatusCopy({ ...base, tleAge: 24 * HOUR + 1 }).code).toBe('snapshot')
  })
})

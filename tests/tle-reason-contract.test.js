// 交互层 × 架构层 的 TLE 原因码契约(集成期锁定,防止两边各自维护名单后漂移)。
//
// 铁律:
//   1) 只有架构侧 tleLoader.DEGRADING_REASONS 标记的原因码才让 UI 降级;
//   2) 纯信息性 note(边缘缓存命中、上游去重…)与纯时效码(snapshot-stale…)不得降级 ——
//      否则会把缓存命中说成降级,或让 DEGRADED 永远盖掉"历史快照"态;
//   3) 未知原因码一律降级,绝不显示实时(看不懂 ≠ 没问题);
//   4) 架构新增的原因码必须有中文文案。
import { describe, it, expect } from 'vitest'
import { DEGRADING_REASONS } from '../src/hooks/tleLoader.js'
import { TLE_REASON_COPY, tleStatusCopy } from '../src/utils/interaction.js'

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const base = {
  count: 16000,
  now: NOW,
  updatedAt: NOW - 3600e3,
  tleAge: 3600e3,
  tleStatus: 'fresh',
  tleSource: 'worker',
}

const ARCHITECTURE_NEW_CODES = [
  'worker-stale-copy',
  'worker-upstream-timeout',
  'worker-upstream-network',
  'worker-upstream-http',
  'worker-upstream-bad-body',
  'worker-upstream-dedup',
  'worker-cache-hit',
  'too-few-records',
]

// 架构侧明确"只记 note、不降级"的码
const INFORMATIONAL_NOTES = [
  'worker-cache-hit',
  'worker-upstream-dedup',
  'worker-not-needed',
  'worker-older-than-local',
  'local-unavailable',
  'local-snapshot-stale',
  'no-meta',
  'too-few-records',
]

const STALENESS_CODES = ['snapshot-stale', 'snapshot-expired', 'snapshot-too-old']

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
})

describe('纯信息性 note 不得降级', () => {
  it('边缘缓存命中 / 上游去重等只记 note,UI 不得说成降级', () => {
    for (const code of INFORMATIONAL_NOTES) {
      const s = tleStatusCopy({ ...base, sourceNotes: [code], degraded: false })
      expect(s.code, code).not.toBe('degraded')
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
  it('8 个新增码全部有非空中文文案', () => {
    for (const code of ARCHITECTURE_NEW_CODES) {
      expect(TLE_REASON_COPY[code], code).toBeTruthy()
      expect(TLE_REASON_COPY[code], code).toMatch(/[\u4e00-\u9fa5]/)
    }
  })
})

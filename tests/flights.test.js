import { describe, it, expect } from 'vitest'
import { normalize, emergencyOf, sourceLabel } from '../src/hooks/useFlights.js'

const base = {
  hex: 'abc123',
  flight: 'CA123 ',
  r: 'B-1234',
  t: 'A320',
  lat: 40,
  lon: 116,
  alt_baro: 30000,
  gs: 450,
  track: 90,
  baro_rate: 1000,
  squawk: '1200',
  seen_pos: 30,
}

describe('emergencyOf', () => {
  it('maps emergency squawk codes', () => {
    expect(emergencyOf({ squawk: '7500' })).toBe('unlawful')
    expect(emergencyOf({ squawk: '7600' })).toBe('radio')
    expect(emergencyOf({ squawk: '7700' })).toBe('general')
  })

  it('ignores non-emergency state hints', () => {
    expect(emergencyOf({ squawk: '1200', emergency: 'none' })).toBeNull()
    expect(emergencyOf({ emergency: 'lifeguard' })).toBeNull()
    expect(emergencyOf({ emergency: 'minfuel' })).toBeNull()
    expect(emergencyOf({ emergency: 'nordo' })).toBe('nordo')
  })

  it('only accepts string/finite-number primitive squawk; rejects objects/arrays/booleans safely', () => {
    expect(emergencyOf({ squawk: 7700 })).toBe('general')
    expect(emergencyOf({ squawk: 7500 })).toBe('unlawful')
    expect(emergencyOf({ squawk: ' 7600 ' })).toBe('radio')
    const bads = [
      { squawk: true }, { squawk: [7700] }, { squawk: { toString: null } },
      { squawk: { toString: () => '7700' } }, { squawk: { valueOf: () => 7700 } },
      { squawk: NaN }, { squawk: Infinity }, { squawk: null }, { squawk: undefined },
      { squawk: '7700', emergency: { toString: null } },
      { squawk: '7700', emergency: ['general'] },
      { squawk: '7700', emergency: true },
    ]
    for (const bad of bads) {
      expect(() => emergencyOf(bad)).not.toThrow()
      // 无效 squawk 不得被误判；只有字符串/有限数字原始值才映射
      if (bad.squawk !== '7700') expect(emergencyOf(bad)).toBeNull()
      else expect(emergencyOf(bad)).toBe('general')
    }
    expect(emergencyOf(null)).toBeNull()
    expect(emergencyOf(undefined)).toBeNull()
  })
})

describe('normalize', () => {
  const fetchedAt = 1_700_000_000_000

  it('converts units and computes real position age', () => {
    const [f] = normalize({ ac: [base] }, fetchedAt)
    expect(f.callsign).toBe('CA123')
    expect(f.reg).toBe('B-1234')
    expect(f.altM).toBe(9144)
    expect(f.speedKmh).toBe(833)
    expect(f.vrateMs).toBe(5.1)
    expect(f.posAgeS).toBe(30)
    expect(f.time).toBe(fetchedAt - 30_000)
    expect(f.emergency).toBeNull()
  })

  it('drops stale positions older than 3 minutes', () => {
    const out = normalize({ ac: [{ ...base, seen_pos: 200 }] }, fetchedAt)
    expect(out).toHaveLength(0)
  })

  it('keeps the aircraft when seen_pos is missing', () => {
    const { seen_pos, ...noAge } = base
    const out = normalize({ ac: [noAge] }, fetchedAt)
    expect(out).toHaveLength(1)
    expect(out[0].posAgeS).toBe(0)
  })

  it('rejects out-of-range coordinates', () => {
    expect(normalize({ ac: [{ ...base, lat: 91 }] }, fetchedAt)).toHaveLength(0)
    expect(normalize({ ac: [{ ...base, lon: 181 }] }, fetchedAt)).toHaveLength(0)
    expect(normalize({ ac: [{ ...base, lat: null }] }, fetchedAt)).toHaveLength(0)
  })

  it('marks ground aircraft and clears altitude', () => {
    const [f] = normalize({ ac: [{ ...base, alt_baro: 'ground' }] }, fetchedAt)
    expect(f.onGround).toBe(true)
    expect(f.altM).toBeNull()
  })

  it('tolerates an empty payload', () => {
    expect(normalize({}, fetchedAt)).toEqual([])
    expect(normalize({ ac: null }, fetchedAt)).toEqual([])
  })

  it('tolerates null/non-object/malformed elements without throwing', () => {
    expect(() => normalize(null, fetchedAt)).not.toThrow()
    expect(normalize({ ac: [null, 42, {}, 'x'] }, fetchedAt)).toEqual([])
    const [f] = normalize({ ac: [{ ...base, flight: 123, r: null, t: 0, hex: undefined }] }, fetchedAt)
    expect(f.hex).toBe('')
    expect(f.callsign).toBe('')
  })

  it('rejects abnormal coordinates (objects/arrays/booleans/strings) without throwing', () => {
    const badCoords = [
      { lat: { toString: null } }, { lat: [40] }, { lat: true }, { lat: '40' },
      { lon: { toString: null } }, { lon: [116] }, { lon: true }, { lon: '116' },
      { lat: NaN }, { lon: Infinity }, { lat: 'ground' },
    ]
    for (const over of badCoords) {
      expect(() => normalize({ ac: [{ ...base, ...over }] }, fetchedAt), JSON.stringify(over)).not.toThrow()
      expect(normalize({ ac: [{ ...base, ...over }] }, fetchedAt), JSON.stringify(over)).toHaveLength(0)
    }
    // 数组元素带伪造字段也拒绝
    const arr = [40, 116]
    arr.lat = 40; arr.lon = 116
    expect(normalize({ ac: [arr] }, fetchedAt)).toHaveLength(0)
  })

  it('guards abnormal numeric/string fields (objects/arrays/booleans/NaN) against throwing or NaN/乱码', () => {
    const weird = {
      ...base,
      flight: { toString: null },
      r: ['B-1234'],
      t: true,
      hex: { toString: null },
      alt_baro: [30000],
      gs: { toString: null },
      dst: [100],
      baro_rate: true,
      track: { toString: null },
      true_heading: ['90'],
      calc_track: true,
      squawk: { toString: null },
      emergency: { toString: null },
      seen_pos: { toString: null },
    }
    expect(() => normalize({ ac: [weird] }, fetchedAt)).not.toThrow()
    const [f] = normalize({ ac: [weird] }, fetchedAt)
    expect(f.callsign).toBe('')
    expect(f.reg).toBe('')
    expect(f.type).toBe('')
    expect(f.hex).toBe('')
    expect(f.coord).toEqual([116, 40])
    expect(f.onGround).toBe(false)
    expect(f.altFt).toBeNull()
    expect(f.altM).toBeNull()
    expect(f.speedKmh).toBeNull()
    expect(f.track).toBeNull()
    expect(f.vrateMs).toBeNull()
    expect(f.squawk).toBe('')
    expect(f.emergency).toBeNull()
    expect(f.distKm).toBeNull()
    expect(f.posAgeS).toBe(0)
    expect(f.time).toBe(fetchedAt)
    for (const v of [f.altM, f.altFt, f.speedKmh, f.track, f.vrateMs, f.distKm, f.posAgeS]) {
      expect(typeof v === 'number' ? Number.isFinite(v) : true).toBe(true)
    }
  })

  it('individually guards each abnormal field and keeps valid fallbacks/normal values', () => {
    const finish = (over) => {
      expect(() => normalize({ ac: [{ ...base, ...over }] }, fetchedAt), JSON.stringify(over)).not.toThrow()
      return normalize({ ac: [{ ...base, ...over }] }, fetchedAt)[0]
    }
    expect(finish({ gs: true }).speedKmh).toBeNull()
    expect(finish({ gs: [450] }).speedKmh).toBeNull()
    expect(finish({ gs: '450' }).speedKmh).toBeNull()
    expect(finish({ gs: Infinity }).speedKmh).toBeNull()
    expect(finish({ gs: NaN }).speedKmh).toBeNull()
    expect(finish({ dst: { toString: null } }).distKm).toBeNull()
    expect(finish({ baro_rate: [1000] }).vrateMs).toBeNull()
    expect(finish({ baro_rate: NaN }).vrateMs).toBeNull()
    expect(finish({ alt_baro: true }).altFt).toBeNull()
    expect(finish({ alt_baro: [30000] }).altFt).toBeNull()
    expect(finish({ alt_baro: 'ground' }).onGround).toBe(true)
    expect(finish({ alt_baro: 'ground' }).altM).toBeNull()
    expect(finish({ track: true }).track).toBeNull()
    expect(finish({ track: [90] }).track).toBeNull()
    expect(finish({ track: '90' }).track).toBeNull()
    // track 非法时回退到同样受保护的有效 true_heading/calc_track
    expect(finish({ track: {}, true_heading: [45], calc_track: 75 }).track).toBe(75)
    expect(finish({ track: true, true_heading: true, calc_track: [45] }).track).toBeNull()
    // squawk/emergency: 仅原始 string/有限 number
    const sq = finish({ squawk: 7700 })
    expect(sq.squawk).toBe('7700')
    expect(sq.emergency).toBe('general')
    expect(finish({ squawk: [7700] }).squawk).toBe('')
    expect(finish({ squawk: true }).squawk).toBe('')
    expect(finish({ squawk: true, emergency: 'general' }).emergency).toBe('general')
    expect(finish({ emergency: ['general'] }).emergency).toBeNull()
    // 正常 readsb 数值行为不变
    const normal = finish({})
    expect(normal.speedKmh).toBe(833)
    expect(normal.vrateMs).toBe(5.1)
    expect(normal.track).toBe(90)
    expect(normal.squawk).toBe('1200')
  })
})

describe('sourceLabel', () => {
  it('keeps the real upstream named by the X-Source header', () => {
    expect(sourceLabel('adsb.lol', 'adsb.lol')).toBe('adsb.lol')
    expect(sourceLabel('adsb.fi', 'adsb.fi')).toBe('adsb.fi')
  })

  it('falls back to the body source when the header is missing', () => {
    // 旧缓存副本没有 X-Source 头,响应体里的 source 仍然准确
    expect(sourceLabel(null, 'adsb.fi')).toBe('adsb.fi')
  })

  it('never reports none as a source name', () => {
    expect(sourceLabel('none', 'none')).toBeNull()
    expect(sourceLabel(null, null)).toBeNull()
    expect(sourceLabel('', undefined)).toBeNull()
  })
})

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { MODULE_IDS, DATA_SOURCES, REALTIME_TYPES } from '../src/content/index.js'

// 相对本文件定位,不受 vitest 工作目录影响
const cache = new Map()
const read = (rel) => {
  if (!cache.has(rel)) cache.set(rel, readFileSync(new URL(rel, import.meta.url), 'utf8'))
  return cache.get(rel)
}

// 源码里的地址有两种写法:完整的字符串字面量,或用 ${常量}、${变量} 拼出来的模板字符串。
// 登记的地址里 {year} 这样的占位符对应模板里的 ${...};基地址如果在同一个文件里定义成字符串常量,
// 也允许以 ${常量名} 的形式出现。两种写法命中任意一种即算存在。
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const templated = (s) => s
  .split(/(\{[^{}]+\})/)
  .map((part) => (part.startsWith('{') ? '\\$\\{[^}]*\\}' : escapeRe(part)))
  .join('')

function endpointPattern(url, src) {
  const variants = [templated(url)]
  for (const [, name, value] of src.matchAll(/const\s+(\w+)\s*=\s*'([^'\n]*)'/g)) {
    if (value && value !== url && url.startsWith(value)) {
      variants.push(`\\$\\{${name}\\}` + templated(url.slice(value.length)))
    }
  }
  return new RegExp(variants.join('|'))
}

// 间隔常量的字面量可能跨行,比较前把连续空白压成一个空格
const flat = (s) => s.replace(/\s+/g, ' ')

// 数值必须以独立数字出现在字面量里:6 匹配 6 * 3600e3,但不匹配 3600
const mentions = (code, value) => new RegExp(`(?<![\\d.])${value}(?![\\d.])`).test(code)

const rows = DATA_SOURCES.map((s) => [s.id, s])

describe('来源说明的结构', () => {
  it('五个模块各有来源', () => {
    for (const id of MODULE_IDS) {
      const n = DATA_SOURCES.filter((s) => s.modules.includes(id)).length
      expect(n, `模块 ${id} 没有登记来源`).toBeGreaterThan(0)
    }
  })

  it('每条来源都写明接入方式、实时性、刷新间隔与降级行为', () => {
    for (const s of DATA_SOURCES) {
      for (const key of ['access', 'refresh', 'fallback']) {
        expect(typeof s[key], `${s.id}.${key}`).toBe('string')
        expect(s[key].trim(), `${s.id}.${key} 是空的`).not.toBe('')
      }
      expect(Object.keys(REALTIME_TYPES), `${s.id}.realtime`).toContain(s.realtime)
      expect(s.endpoints.length, `${s.id} 没有登记调用地址`).toBeGreaterThan(0)
      expect(s.timings.length, `${s.id} 没有登记间隔或缓存`).toBeGreaterThan(0)
    }
  })
})

describe('登记的调用地址真实存在于源码', () => {
  it.each(rows)('%s', (_id, s) => {
    for (const e of s.endpoints) {
      const src = read(`../${e.file}`)
      expect(src, `${e.url} 不在 ${e.file} 里`).toMatch(endpointPattern(e.url, src))
    }
  })
})

describe('登记的间隔与缓存常量真实存在于源码', () => {
  it.each(rows)('%s', (_id, s) => {
    for (const t of s.timings) {
      expect(flat(read(`../${t.file}`)), `${t.label}: ${t.code} 不在 ${t.file} 里`).toContain(flat(t.code))
      expect(mentions(t.code, t.value), `${t.label}: 字面量 ${t.code} 里没有数值 ${t.value}`).toBe(true)
    }
  })
})

describe('航班双源降级说明与 Worker 当前实现一致', () => {
  const lol = DATA_SOURCES.find((s) => s.id === 'adsb-lol')
  const fi = DATA_SOURCES.find((s) => s.id === 'adsb-fi')

  it('adsb.lol 覆盖可重试失败第二窗口并行、4xx/429、主源空数组、502 与空结果来源 none', () => {
    expect(lol).toBeTruthy()
    expect(lol.fallback).toContain('超时/网络/5xx')
    expect(lol.fallback).toContain('第二窗口并行')
    expect(lol.fallback).toContain('首个非空有效数组')
    expect(lol.fallback).toContain('4xx/429')
    expect(lol.fallback).toContain('空数组')
    expect(lol.fallback).toContain('502')
    expect(lol.fallback).toContain('none')
  })

  it('adsb.fi 说明与主源共用请求并在可重试失败后并行、空结果来源标 none', () => {
    expect(fi).toBeTruthy()
    expect(fi.refresh).toContain('第二窗口')
    expect(fi.refresh).toContain('并行')
    expect(fi.refresh).toContain('4xx/429')
    expect(fi.refresh).toContain('空数组')
    expect(fi.fallback).toContain('502')
    expect(fi.fallback).toContain('none')
  })
})

describe('调用地址的协议', () => {
  const endpoints = DATA_SOURCES.flatMap((s) => s.endpoints.map((e) => ({ id: s.id, ...e })))

  it('外部地址一律 https 或 wss', () => {
    const external = endpoints.filter((e) => e.via !== 'snapshot')
    expect(external.length).toBeGreaterThan(0)
    for (const e of external) {
      expect(e.url, `${e.id} ${e.url}`).toMatch(/^(https|wss):\/\//)
    }
  })

  it('相对地址只用于同源的静态快照', () => {
    for (const e of endpoints.filter((x) => x.via === 'snapshot')) {
      expect(e.url, `${e.id} ${e.url}`).toMatch(/^\/data\/[\w.-]+$/)
    }
  })
})

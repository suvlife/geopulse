import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { SITE, MODULES, MODULE_IDS } from '../src/content/index.js'

// 相对本文件定位,不受 vitest 工作目录影响
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

describe('content: module menu', () => {
  it('declares exactly the five modules in menu order', () => {
    expect(MODULES).toHaveLength(5)
    expect(MODULE_IDS).toEqual(['typhoon', 'quake', 'flight', 'satellite', 'ship'])
  })

  it('gives every module a non-empty id, icon and label', () => {
    for (const m of MODULES) {
      expect(typeof m.id).toBe('string')
      expect(m.id).toMatch(/^[a-z]+$/)
      expect(typeof m.icon).toBe('string')
      expect(m.icon.length).toBeGreaterThan(0)
      expect(typeof m.label).toBe('string')
      expect(m.label.length).toBeGreaterThan(0)
    }
  })

  it('uses each id and icon only once', () => {
    expect(new Set(MODULE_IDS).size).toBe(MODULES.length)
    expect(new Set(MODULES.map((m) => m.icon)).size).toBe(MODULES.length)
  })

  it('is frozen so the menu cannot be mutated at runtime', () => {
    expect(Object.isFrozen(MODULES)).toBe(true)
    for (const m of MODULES) expect(Object.isFrozen(m)).toBe(true)
  })
})

describe('content: site', () => {
  it('keeps the brand name and logo', () => {
    expect(SITE.name).toBe('GeoPulse')
    expect(SITE.logo).toBe('🌐')
  })

  it('defaults to a module that exists in the menu', () => {
    expect(MODULE_IDS).toContain(SITE.defaultModule)
  })

  it('derives the tagline from the menu labels', () => {
    expect(SITE.tagline).toBe(MODULES.map((m) => m.label).join(' · '))
    expect(SITE.tagline).toBe('台风 · 地震 · 航班 · 卫星 · 船舶')
  })
})

// 菜单是数据,分支是代码:两边靠 mode 字符串约定,这里防止悄悄漂移
// (多一个菜单项没实现会静默落到默认模块,少一个菜单项则分支永远走不到)
describe('content: menu matches the code', () => {
  const sources = {
    'App.jsx': read('../src/App.jsx'),
    'Legend.jsx': read('../src/components/Legend.jsx'),
  }

  // 只取独立的 mode 比较;(?<![.\w]) 排除 ship.mode === 'demo' 这类对象属性
  const comparedIds = (src) => [...src.matchAll(/(?<![.\w])mode === '([a-z]+)'/g)].map((m) => m[1])

  it('only branches on declared module ids', () => {
    for (const [name, src] of Object.entries(sources)) {
      for (const id of comparedIds(src)) {
        expect(MODULE_IDS, `${name}: mode === '${id}' 不在菜单里`).toContain(id)
      }
    }
  })

  it('has a branch for every menu module (the default module uses the else fallback)', () => {
    for (const [name, src] of Object.entries(sources)) {
      for (const id of MODULE_IDS) {
        const handled = id === SITE.defaultModule || src.includes(`mode === '${id}'`)
        expect(handled, `${name}: 菜单模块 ${id} 没有对应分支`).toBe(true)
      }
    }
  })
})

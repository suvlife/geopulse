// R2 UI 完善改造的接线守卫（源码 + CSS）。
//
// 当前测试环境是 node（没有 jsdom）：焦点、Tab 循环、首次挂载不滚动这类行为
// 不能在 React 事件里真实点击，本文件用「有上下文的」源码断言锁定接线：
// 断言具体调用/比较/媒体块，而不是只检查某个单词出现过。
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Legend from '../src/components/Legend.jsx'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

// ── CSS 解析：先按 main.jsx 的 import 顺序拼装，再附加 src 下其余 .css ────────
function walkCss(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = `${dir}/${name}`
    if (statSync(p).isDirectory()) out.push(...walkCss(p))
    else if (name.endsWith('.css')) out.push(p)
  }
  return out
}

function cssBundle() {
  const mainRel = 'src/main.jsx'
  const mainUrl = new URL(`../${mainRel}`, import.meta.url)
  const mainSrc = read(mainRel)
  const ordered = [...mainSrc.matchAll(/import\s+['"]([^'"]+\.css)['"]/g)]
    .filter((m) => m[1].startsWith('.'))
    .map((m) => fileURLToPath(new URL(m[1], mainUrl)))
  const srcDir = fileURLToPath(new URL('../src', import.meta.url))
  for (const file of walkCss(srcDir)) if (!ordered.includes(file)) ordered.push(file)
  return ordered.map((f) => readFileSync(f, 'utf8')).join('\n')
}

// 返回所有 @media 块（含 query 与 body）
function mediaBlocks(css) {
  const blocks = []
  const re = /@media\s*([^{]+)\{/g
  let m
  while ((m = re.exec(css))) {
    const open = re.lastIndex - 1
    let depth = 0
    let i = open
    for (; i < css.length; i++) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') {
        depth--
        if (depth === 0) {
          i++
          break
        }
      }
    }
    blocks.push({ query: m[1].trim(), body: css.slice(open + 1, i - 1), start: m.index, end: i })
    re.lastIndex = i
  }
  return blocks
}

function stripMedia(css) {
  let out = ''
  let last = 0
  for (const b of mediaBlocks(css)) {
    out += `${css.slice(last, b.start)} `
    last = b.end
  }
  return out + css.slice(last)
}

const maxWidthOf = (query) => {
  const m = query.match(/max-width:\s*(\d+(?:\.\d+)?)px/)
  return m ? Number(m[1]) : null
}
const minWidthOf = (query) => {
  const m = query.match(/min-width:\s*(\d+(?:\.\d+)?)px/)
  return m ? Number(m[1]) : null
}

// 选择器组里包含 selector 的规则声明
function rulesWith(text, selector) {
  const out = []
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].includes(selector)) out.push(m[2])
  }
  return out
}

const declarations = (texts) => texts.join(';\n')

function cssTests(css) {
  const base = stripMedia(css)
  const blocks = mediaBlocks(css)
  const at = (width) => blocks.filter((b) => maxWidthOf(b.query) === width)
  const over = (width) => blocks.filter((b) => {
    const w = maxWidthOf(b.query)
    const mn = minWidthOf(b.query)
    return w == null ? mn != null && mn >= width : w >= width
  })

  describe('R2-06 移动端顶栏与面板吸顶（CSS 媒体块）', () => {
    it('status-compact 桌面隐藏、≤860 显示（不是纯颜色点）', () => {
      const baseDecl = declarations(rulesWith(base, '.status-compact'))
      const desktopHidden = /display:\s*none/.test(baseDecl)
        || over(861).some((b) => /display:\s*none/.test(declarations(rulesWith(b.body, '.status-compact'))))
      expect(desktopHidden, '桌面应隐藏紧凑状态文本').toBe(true)
      const mobile = declarations(at(860).flatMap((b) => rulesWith(b.body, '.status-compact')))
      expect(mobile, '≤860 应有 .status-compact 规则').not.toBe('')
      expect(mobile).toMatch(/display:\s*(?:inline|inline-flex|inline-block|flex|block)/)
      expect(mobile).not.toMatch(/display:\s*none/)
      // 宽度变化不得把顶栏撑出横向溢出：短状态必须可收缩 + 省略
      expect(baseDecl).toMatch(/min-width:\s*0/)
      expect(baseDecl).toMatch(/overflow:\s*hidden/)
      expect(baseDecl).toMatch(/text-overflow:\s*ellipsis/)
      expect(baseDecl).toMatch(/white-space:\s*nowrap/)
    })

    it('品牌名只在 ≤340 隐藏（390/375 保留 GeoPulse 文字）', () => {
      const hideBlocks = blocks.filter((b) => {
        const decls = rulesWith(b.body, '.brand-name').join(';')
        return /display:\s*none/.test(decls)
      })
      const widths = hideBlocks.map((b) => maxWidthOf(b.query))
      expect(widths.some((w) => w != null && w <= 340), '缺少 ≤340 的隐藏规则').toBe(true)
      for (const w of widths) expect(w, '品牌名不得在 >340 的断点隐藏').toBeLessThanOrEqual(340)
      const baseHide = /display:\s*none/.test(declarations(rulesWith(base, '.brand-name')))
      expect(baseHide, '品牌名不应在桌面默认隐藏').toBe(false)
      // 旧规则在 ≤420 隐藏，必须下移；这里确认 420 断点没有隐藏 brand-name
      for (const b of at(420)) {
        expect(declarations(rulesWith(b.body, '.brand-name'))).not.toMatch(/display:\s*none/)
      }
    })

    it('≤560 底图选择器放宽到 ~150px，375 生效档位仍不低于可辨阈值', () => {
      // 375 宽会同时命中 max-width:560 与 max-width:380；两档都必须纳入守卫
      const applicable = [
        ...rulesWith(base, '.basemap-select'),
        ...blocks
          .filter((b) => {
            const w = maxWidthOf(b.query)
            return w != null && w >= 375
          })
          .flatMap((b) => rulesWith(b.body, '.basemap-select')),
      ]
      const widths = applicable
        .map((d) => d.match(/max-width:\s*(\d+(?:\.\d+)?)px/))
        .filter(Boolean)
        .map((m) => Number(m[1]))
      expect(widths.length, '未找到 .basemap-select 宽度规则').toBeGreaterThan(0)
      // 375 档明确用到 ≤380 的 132px 规则，且与 ≤560 的 150px 宽档同时存在
      expect(widths.some((w) => w >= 140 && w <= 150), '缺少 ≤560 的 ~150px 规则').toBe(true)
      for (const w of widths) {
        expect(w, `375 生效的 max-width ${w}px 过窄，提供方不可辨`).toBeGreaterThanOrEqual(130)
      }
    })

    it('≤860 面板标题吸顶且不透明/半透明底、有 z-index', () => {
      const decl = declarations(at(860).flatMap((b) => rulesWith(b.body, '.gp-panel-head')))
      expect(decl, '≤860 缺少 .gp-panel-head 规则').not.toBe('')
      expect(decl).toMatch(/position:\s*(?:-webkit-)?sticky/)
      expect(decl).toMatch(/top:\s*0(?:px)?;?/)
      expect(decl).toMatch(/z-index:\s*\d+/)
      expect(decl).toMatch(/background(?:-color)?:\s*var\(--gp-(?:bg-elev|surface)/)
    })
  })
}

// ── App 接线 ───────────────────────────────────────────────────────────────
describe('App 状态 / 筛选 / 图例 / 无障碍接线', () => {
  const src = read('src/App.jsx')
  const statusesBlock = (() => {
    const start = src.indexOf('const statuses = useMemo')
    const end = src.indexOf('const status = statuses[mode]')
    return start >= 0 && end > start ? src.slice(start, end) : ''
  })()

  it('typhoon/quake/flight 的 status 使用本地化后的 errorReason（不再传英文原文）', () => {
    expect(statusesBlock, '找不到 statuses 组装块').not.toBe('')
    expect((src.match(/errorReason\(/g) || []).length, 'errorReason 调用次数').toBeGreaterThanOrEqual(4)
    // resolveDataStatus 的输入仍需要原始 error 来判定 code；真正呈现给用户的是
    // statusCopy 上下文里的本地化文案。逐模块检查后者，而不是在整块里禁用 error 字样。
    for (const [mod, v] of [['typhoon', 'ty'], ['quake', 'eq'], ['flight', 'fl']]) {
      const localized = new RegExp(
        `module: '${mod}',[\\s\\S]{0,80}?error: ${v}\\.error\\s*\\?\\s*errorReason\\(${v}\\.error\\)`
      )
      expect(statusesBlock, `${mod} 的 statusCopy 未本地化 error`).toMatch(localized)
    }
  })

  it('地震状态计数使用原始 eq.quakes.length，并把 total 交给面板', () => {
    expect(src).toMatch(/count:\s*eq\.quakes\.length/)
    expect(src).toMatch(/total=\{eq\.quakes\.length\}/)
  })

  it('Legend 拿到 heatmap 与 shipColorBy', () => {
    const legend = src.match(/<Legend[\s\S]*?\/>/)?.[0] || ''
    expect(legend, '<Legend>').not.toBe('')
    expect(legend).toMatch(/heatmap=\{quakeParams\.heatmap\}/)
    expect(legend).toMatch(/shipColorBy=\{shipColorBy\}/)
    expect(legend).toMatch(/colorBy=\{quakeParams\.colorBy\}/)
  })

  it('桌面 .updated 带完整状态 title；窄屏紧凑状态不是纯颜色点', () => {
    expect(src).toMatch(/title=\{status\.headline\}/)
    expect(src).toContain('status-compact')
    const compact = src.match(/<span[^>]*status-compact[\s\S]{0,240}?<\/span>/)?.[0] || ''
    expect(compact, '.status-compact JSX').not.toBe('')
    expect(compact).not.toMatch(/aria-hidden/)
    expect(compact).toMatch(/title=/)
  })

  it('地图 canvas aria-label 不再依赖布局（不再说「左侧列表」）', () => {
    expect(src).toContain('方向键平移')
    expect(src).toContain('数据面板列表')
    expect(src).not.toContain('左侧列表')
    expect(src).toMatch(/canvas\?\.setAttribute\('aria-label'/)
  })

  it('tab 使用纯中文 aria-label，图标包在 aria-hidden 容器里', () => {
    expect(src).toMatch(/aria-label=\{m\.label\}/)
    expect(src).toMatch(/<span[^>]*aria-hidden="true"[^>]*>\s*\{m\.icon\}\s*<\/span>/)
  })
})

// ── PanelFrame：首次挂载不自动滚动，revealKey 变化仍 reveal ────────────────
describe('R2-06 PanelFrame 首次挂载不滚动', () => {
  const src = read('src/components/ui/PanelFrame.jsx')

  it('保留 select-focus 依赖的字面守卫与依赖数组', () => {
    expect(src).toMatch(/if \(revealKey == null \|\| !open\) return/)
    expect(src).toMatch(/\[\s*revealKey,\s*open\s*\]/)
    expect(src).toMatch(/\[data-gp-detail\]/)
    expect(src).toMatch(/scrollTop/)
  })

  it('用 ref 记录 mount 基线，并在 reveal 之前与当前 revealKey 比较', () => {
    // 基线必须来自 revealKey（挂载时的值），而不是布尔「第一次」标记：
    // 收起态挂载后展开时，同一次选中不应被当成新选中而滚动
    const baseline = src.match(/const\s+[A-Za-z_$][\w$]*\s*=\s*useRef\(\s*(?:revealKey)\s*\)/)
    expect(baseline, '缺少 useRef(revealKey) 的 mount 基线').toBeTruthy()
    const cmp = src.match(/if \(\s*(?:revealKey\s*(?:===|==)\s*[A-Za-z_$][\w$]*\.current|[A-Za-z_$][\w$]*\.current\s*(?:===|==)\s*revealKey)(?:[^)]*)?\)\s*return/)
    expect(cmp, '缺少 revealKey 与 mount 基线的比较').toBeTruthy()
    // 比较需配合"是否已发生过选中"的状态：否则收起后再展开会被误判为首次挂载而不再 reveal
    expect(src).toMatch(/hasRevealedRef/)
    // 挂载/切换模块时另有一个 scrollTop = 0 复位；这里要锁定的是 reveal 路径内
    // 「基线比较 → 滚动」的顺序（用 += 的滚动语句定位）。
    const scroll = src.indexOf('section.scrollTop +=', cmp.index)
    expect(scroll, '比较之后缺少真正的 reveal 滚动').toBeGreaterThan(-1)
    expect(cmp.index, '比较必须发生在滚动之前').toBeLessThan(scroll)
    // 基线比较之后仍保留真正的 reveal 路径，并推进基线（下一次 revealKey 变化才 reveal）
    expect(src).toMatch(/reveal\(\)/)
    expect(src.slice(cmp.index, cmp.index + 200)).toMatch(/\.current = revealKey/)
    // 切换模块 / 首次进入时重置到顶部（台风首屏能看到标题/徽标/历史快照提示）
    expect(src).toMatch(/useEffect\(\(\) => \{[\s\S]{0,160}scrollTop = 0[\s\S]{0,60}\}, \[mode\]\)/)
  })
})

// ── SearchField：清除后焦点回到 input ──────────────────────────────────────
describe('R2-07 SearchField 清除后焦点回 input', () => {
  const src = read('src/components/ui/SearchField.jsx')

  it('input 持有 ref，且清空路径调用聚焦', () => {
    expect(src).toMatch(/useRef\(/)
    expect(src).toMatch(/ref=\{(?:inputRef|searchRef|fieldRef)\}/)
    expect(src).toMatch(/\.current(?:[^\n]{0,20})?focus|\.current\?\.focus/)
    const button = src.match(/<button[\s\S]*?gp-search-clear[\s\S]*?<\/button>/)?.[0]
    expect(button, '清除按钮').toBeTruthy()
    // 内联 handler 或命名 handler 都必须最终走到聚焦逻辑
    const inlineFocus = /focus|focusInput|requestAnimationFrame/.test(button)
    const handlerName = button.match(/onClick=\{([A-Za-z_$][\w$]*)\}/)?.[1]
    let handlerFocus = false
    if (handlerName) {
      const at = src.indexOf(`const ${handlerName}`)
      expect(at, `找不到 ${handlerName} 定义`).toBeGreaterThan(-1)
      handlerFocus = /focus/i.test(src.slice(at, at + 320))
    }
    expect(inlineFocus || handlerFocus, '清空按钮必须把焦点还给 input').toBe(true)
  })

  it('聚焦发生在按钮可能卸载之后（rAF 等延迟），或按钮不再随 value 卸载', () => {
    const hasDeferredFocus = /requestAnimationFrame|queueMicrotask|setTimeout/.test(src)
    const buttonAlwaysVisible = !/\{value && \(/.test(src)
    expect(hasDeferredFocus || buttonAlwaysVisible, '缺少卸载后恢复焦点的机制').toBe(true)
  })

  it('Escape 清空行为保留', () => {
    expect(src).toMatch(/e\.key === 'Escape'/)
    expect(src).toContain("onChange?.('')")
  })
})

// ── HelpPanel：role=dialog + Tab 循环 + 焦点归还 ────────────────────────────
describe('R2-07 HelpPanel 焦点陷阱与归还', () => {
  const src = read('src/content/HelpPanel.jsx')

  it('Tab / Shift+Tab 在抽屉内循环', () => {
    // 「不是 Tab 就 return」与「是 Tab 就处理」两种写法都接受
    expect(src).toMatch(/key\s*(?:!==|===?)\s*'Tab'/)
    expect(src).toMatch(/shiftKey/)
    expect(src).toMatch(/preventDefault\(\)/)
    expect(src).toMatch(/querySelectorAll/)
    expect((src.match(/\.focus\(/g) || []).length).toBeGreaterThanOrEqual(2)
  })

  it('记录打开前的焦点并在关闭/卸载时归还', () => {
    expect(src).toMatch(/document\.activeElement/)
    expect(src).toMatch(/(opener|returnFocus|previousFocus|previouslyFocused|activeElementRef)[\s\S]{0,220}focus/)
    // 打开时焦点进入抽屉的既有行为仍在
    expect(src).toMatch(/(?:panelRef\.current|const el = panelRef\.current)[\s\S]{0,200}\.focus\(/)
  })

  it('Escape 关闭与既有 id / aria-labelledby 保留', () => {
    expect(src).toMatch(/key === 'Escape'/)
    expect(src).toContain('id="help-panel"')
    expect(src).toContain('aria-labelledby="help-title"')
  })

  it('模态焦点封闭：背景遮罩 + focusin 拉回 + 外部焦点 Tab 仍被约束', () => {
    expect(src).toContain('help-scrim')
    expect(src).toContain('focusin')
    expect(src).toMatch(/addEventListener\('focusin'/)
    expect(src).toMatch(/removeEventListener\('focusin'/)
    expect(src).toMatch(/!panel\.contains\(active\)/)
    expect(src).toMatch(/panel\.contains\(e\.target\)/)
    // 关闭归还焦点时不能被自己的 focusin 陷阱抢回（closingRef 守卫）
    expect(src).toContain('closingRef')
    const css = read('src/styles.css')
    expect(css).toMatch(/\.help-scrim\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*29/s)
  })
})

// ── R2-04 清除全部筛选后焦点回到稳定元素 + 卫星兜底 ────────────────────────
describe('R2 返工守卫：清除筛选焦点与筛选计数', () => {
  const src = read('src/components/ShipPanel.jsx')

  it('清除全部筛选卸载按钮后把焦点移到搜索框', () => {
    expect(src).toMatch(/clearFilters[\s\S]{0,400}getElementById\('gp-search-ship'\)[\s\S]{0,80}focus/)
    expect(src).toContain('requestAnimationFrame')
  })

  it('列表计数把国籍/船型筛选传入 resultCountCopy（filtered: hasFilter）', () => {
    expect(src).toMatch(/resultCountCopy\(\{[\s\S]{0,240}filtered:\s*hasFilter/)
  })

  it('已选但跌出 top8 的国籍按全量计数展示，不硬编码 0', () => {
    expect(src).toMatch(/countryCount/)
    expect(src).not.toMatch(/已选 · 0 艘/)
  })
})

// ── R2-02 船舶来源三态在 hook 接线 ─────────────────────────────────────────
describe('R2-02 useShips 来源三态', () => {
  const src = read('src/hooks/useShips.js')

  it('sourceNote.connecting 存在于 hook 的来源映射', () => {
    expect(src).toContain('sourceNote.connecting')
  })

  it('「演示数据」来源只在 mode === demo 时出现', () => {
    const uses = [...src.matchAll(/sourceNote\.demo/g)].map((m) => m.index)
    expect(uses.length).toBeGreaterThan(0)
    for (const idx of uses) {
      const before = src.slice(Math.max(0, idx - 180), idx)
      expect(before, `sourceNote.demo 前缺少 demo 模式守卫：…${before.slice(-80)}`)
        .toMatch(/mode === 'demo'|case 'demo'|=== 'demo'|'demo'\s*:/)
    }
  })
})

// ── R2-04 船舶筛选可撤销（点击行为在 SSR 测不到，锁接线） ───────────────────
describe('R2-04 船舶筛选可撤销', () => {
  const src = read('src/components/ShipPanel.jsx')

  it('「清除全部筛选」同时清空 query / 已选国籍 / 船型过滤', () => {
    const at = src.indexOf('const clearFilters')
    expect(at, '缺少 clearFilters').toBeGreaterThan(-1)
    const body = src.slice(at, at + 240)
    expect(body).toMatch(/setQuery\(''\)/)
    expect(body).toMatch(/setVisibleCountries\(new Set\(\)\)/)
    expect(body).toMatch(/setVisibleTypes\(\{\}\)/)
    expect(src).toMatch(/onClick=\{clearFilters\}/)
    expect(src).toContain('清除全部筛选')
  })

  it('跌出 top8 的已选国籍 chip 复用同一套可取消逻辑', () => {
    const at = src.indexOf('const toggleCountry')
    expect(at, '缺少 toggleCountry').toBeGreaterThan(-1)
    const body = src.slice(at, at + 220)
    expect(body).toMatch(/if \(n\.has\(country\)\) n\.delete\(country\)/)
    const extra = src.match(/extraCountries\.map\([\s\S]{0,360}/)?.[0] || ''
    expect(extra, '缺少 extraCountries 渲染').not.toBe('')
    expect(extra).toMatch(/onClick=\{\(\) => toggleCountry\(country\)\}/)
    expect(extra).toMatch(/aria-label|label=/)
  })
})

// ── R2-05 图例色阶与图层同源 ───────────────────────────────────────────────
describe('R2-05 地震热力图例与 quakeLayers 同源', () => {
  const qSrc = read('src/layers/quakeLayers.js')
  const lSrc = read('src/components/Legend.jsx')

  const heatImport = (src) => {
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      if (/HEAT/i.test(m[1])) return { names: m[1], from: m[2] }
    }
    return null
  }

  it('quakeLayers 不再自己定义热力常量，而是从共享模块导入', () => {
    expect(qSrc).not.toMatch(/const\s+[A-Z_]*HEAT[A-Z_]*\s*=\s*\[/)
    const heat = heatImport(qSrc)
    expect(heat, 'quakeLayers 未导入 HEAT_* 常量').toBeTruthy()
    expect(qSrc).toContain('HEAT')
  })

  it('Legend 从同一个非 deck 模块取得色阶，且不引入 quakeLayers', () => {
    const qHeat = heatImport(qSrc)
    const lHeat = heatImport(lSrc)
    expect(lHeat, 'Legend 未导入 HEAT_* 常量').toBeTruthy()
    expect(lSrc).not.toMatch(/from\s+['"][^'"]*(?:quakeLayers|satelliteLayers)\.js['"]/)
    const qUrl = new URL(qHeat.from, new URL('../src/layers/quakeLayers.js', import.meta.url))
    const lUrl = new URL(lHeat.from, new URL('../src/components/Legend.jsx', import.meta.url))
    expect(lUrl.href, 'Legend 与 quakeLayers 必须引用同一个色阶模块').toBe(qUrl.href)
  })

  it('Legend 热力图色块确实使用共享色阶的 RGB 值', async () => {
    const qHeat = heatImport(qSrc)
    expect(qHeat).toBeTruthy()
    const modUrl = new URL(qHeat.from, new URL('../src/layers/quakeLayers.js', import.meta.url))
    const mod = await import(modUrl.href)
    const palettes = Object.entries(mod)
      .filter(([, v]) => Array.isArray(v) && v.length >= 3
        && v.every((c) => Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every((n) => Number.isFinite(Number(n)))))
    expect(palettes.length, '共享模块里没有可用的热力色阶').toBeGreaterThan(0)
    const html = renderToStaticMarkup(createElement(Legend, { mode: 'quake', colorBy: 'mag', heatmap: true }))
    const colors = [...html.matchAll(/background\s*:\s*rgb\(([^)]*)\)/g)]
      .map((m) => m[1].split(',').map((v) => Number(v.trim())).slice(0, 3))
    expect(colors.length).toBeGreaterThanOrEqual(4)
    const samePalette = palettes.some(([, pal]) => colors.every((c) =>
      pal.some((p) => p[0] === c[0] && p[1] === c[1] && p[2] === c[2])))
    expect(samePalette, 'Legend 色块与共享热力色阶不一致').toBe(true)
  })
})

// CSS 测试最后执行读取（放这里保持文件结构清晰）
cssTests(cssBundle())

// 模块 tab 的键盘激活契约：Enter / Space 必须能切换模块。
//
// 做法与本仓一致（SSR 渲染 + 源码守卫 + 纯函数）：
//   1) tab 必须是原生 <button type="button">，激活行为由浏览器提供（Enter / Space → click）；
//   2) 方向键 roving 处理器不得拦截 Enter / Space（rovingIndex 返回 -1 时必须先 return，
//      preventDefault 只能出现在守卫之后）；
//   3) 全站不得有别的 keydown 监听把 Enter / Space 吃掉。
// 真实浏览器里的按键行为另由 Chrome（puppeteer-core）对着构建产物实测。
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import App from '../src/App.jsx'
import { rovingIndex } from '../src/utils/interaction.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const html = renderToStaticMarkup(<App />)
const appSrc = readFileSync(join(ROOT, 'src/App.jsx'), 'utf8')

const tagsOf = (name, src = html) =>
  [...src.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0])
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}
const tabs = tagsOf('button').filter((t) => attr(t, 'role') === 'tab')

const walk = (dir) => {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.[jt]sx?$/.test(name)) out.push(p)
  }
  return out
}

describe('tab 的 Enter / Space 激活', () => {
  it('五个 tab 都是原生 button（激活由浏览器原生提供）', () => {
    expect(tabs).toHaveLength(5)
    for (const t of tabs) {
      expect(attr(t, 'type'), t).toBe('button')
      expect(attr(t, 'aria-selected'), t).toMatch(/^(true|false)$/)
    }
  })

  it('方向键处理器不接管 Enter / Space（保持原生激活）', () => {
    for (const key of ['Enter', ' ', 'Spacebar']) {
      expect(rovingIndex(0, key, 5), key).toBe(-1)
      expect(rovingIndex(4, key, 5), key).toBe(-1)
    }
  })

  it('onTabKeyDown 在 preventDefault 之前先对「不接管的按键」return', () => {
    const start = appSrc.indexOf('const onTabKeyDown')
    expect(start).toBeGreaterThan(-1)
    const body = appSrc.slice(start, start + 400)
    expect(body).toMatch(/rovingIndex\(/)
    const guard = body.indexOf('if (next < 0) return')
    const prevent = body.indexOf('e.preventDefault()')
    expect(guard, '缺少「不接管就 return」的守卫').toBeGreaterThan(-1)
    expect(prevent, 'preventDefault 必须在守卫之后').toBeGreaterThan(guard)
  })

  it('tab 的激活仍走 onClick（键盘与指针同一条路径）', () => {
    expect(appSrc).toMatch(/onClick=\{\(\) => selectModule\(m\.id\)\}/)
  })

  it('src 里没有任何 keydown 处理会吃掉 Enter / Space', () => {
    const offenders = []
    for (const file of walk(join(ROOT, 'src'))) {
      const src = readFileSync(file, 'utf8')
      if (!/keydown/i.test(src)) continue
      // 只处理 Escape 的监听不算拦截；出现 Enter / Spacebar / ' ' 的按键判断才算
      if (/(key\s*===?\s*['"](Enter|Spacebar| )['"])/.test(src)) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})

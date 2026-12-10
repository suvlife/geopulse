import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup, renderToPipeableStream } from 'react-dom/server'
import SatelliteGlobeLazy from '../src/components/SatelliteGlobeLazy.jsx'

// 用 stub 顶替真实地球组件:验证 wrapper 只负责懒加载 + 降级,props 原样透传
vi.mock('../src/components/SatelliteGlobe.jsx', () => ({
  default: (props) =>
    createElement('div', {
      'data-stub': 'globe',
      'data-props': Object.keys(props).sort().join(','),
    }),
}))

const PROPS = {
  positionsRef: { current: [] },
  frameRef: { current: 0 },
  visibleGroupsRef: { current: {} },
  selected: null,
  orbitPath: [],
  showFootprint: true,
  onClick: () => {},
}

const renderAsync = (element) =>
  new Promise((resolve, reject) => {
    let html = ''
    const stream = renderToPipeableStream(element, {
      onAllReady() {
        stream.pipe({
          // React 18 的 pipeable stream 写出的是 Uint8Array(不是 Buffer)
          write: (chunk) => { html += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8') },
          end: () => resolve(html),
          on: () => {},
        })
      },
      onError: reject,
    })
  })

describe('SatelliteGlobeLazy', () => {
  it('shows a Chinese loading fallback while the globe chunk is pending', () => {
    const html = renderToStaticMarkup(createElement(SatelliteGlobeLazy, PROPS))
    expect(html).toContain('卫星地球加载中')
    expect(html).toContain('role="status"')
  })

  it('passes every prop through to the lazy globe component', async () => {
    const html = await renderAsync(createElement(SatelliteGlobeLazy, PROPS))
    expect(html).toContain('data-stub="globe"')
    expect(html).toContain(
      `data-props="${Object.keys(PROPS).sort().join(',')}"`
    )
  })

  it('does not render the loading fallback once the chunk resolves', async () => {
    const html = await renderAsync(createElement(SatelliteGlobeLazy, PROPS))
    expect(html).not.toContain('卫星地球加载中')
  })
})

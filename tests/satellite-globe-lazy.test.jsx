import { describe, it, expect, vi } from 'vitest'
import { Children, createElement } from 'react'
import { renderToStaticMarkup, renderToPipeableStream } from 'react-dom/server'
import SatelliteGlobeLazy, { GlobeErrorBoundary } from '../src/components/SatelliteGlobeLazy.jsx'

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

describe('SatelliteGlobeLazy 错误态', () => {
  // SSR 不会触发 React 错误边界,这里直接实例化并置为错误态,锁定真实 JSX 产物
  const renderErrorState = () => {
    const onRetry = vi.fn()
    const boundary = new GlobeErrorBoundary({ onRetry })
    boundary.state = { error: new Error('chunk load failed') }
    return { html: renderToStaticMarkup(boundary.render()), boundary, onRetry }
  }

  const findButton = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'button') return node
    return Children.toArray(node.props?.children).map(findButton).find(Boolean) ?? null
  }

  it('错误态容器带 map-error 类且重试按钮有可访问名称', () => {
    const { html } = renderErrorState()
    const container = html.match(/<div[^>]*>/)?.[0] ?? ''
    expect(container).toContain('map-error')
    expect(container).toContain('role="alert"')
    expect(container).not.toMatch(/pointer-events/i)
    const button = html.match(/<button[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(button).toContain('aria-label="重新加载卫星地球"')
    expect(button.replace(/<[^>]+>/g, '').trim()).toContain('重新加载')
  })

  it('重试按钮点击后仍回调 onRetry(version 递增逻辑不变)', () => {
    const { boundary, onRetry } = renderErrorState()
    const button = findButton(boundary.render())
    expect(button).not.toBeNull()
    button.props.onClick()
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})

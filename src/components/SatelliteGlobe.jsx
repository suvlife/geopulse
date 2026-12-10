import { useEffect, useRef } from 'react'
import { Deck } from '@deck.gl/core'
import { getGlobeView, buildSatelliteLayers, resetSatelliteLayerCache } from '../layers/satelliteLayers.js'
import { createFrameGate } from '../layers/frameGate.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

function getTooltip({ object }) {
  // 经度 0(本初子午线)是合法位置,不能用 truthy 判断
  if (!object || object.lon == null || object.alt < 0) return null
  const style = {
    background: 'rgba(12,16,30,0.92)', color: '#e8ecf6', fontSize: '12px',
    padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)',
    maxWidth: '260px',
  }
  const altKm = (object.alt / 1000).toFixed(0)
  return {
    html: `<b>${esc(object.name)}</b><br/>
      NORAD ${esc(object.norad)} · ${altKm} km<br/>
      <span style="opacity:0.7">点击查看详情与照片</span>`,
    style,
  }
}

export default function SatelliteGlobe({
  positionsRef, frameRef, visibleGroupsRef,
  selected, orbitPath, showFootprint, onClick,
}) {
  const canvasRef = useRef(null)
  const deckRef = useRef(null)
  const gateRef = useRef(null)
  const onClickRef = useRef(onClick)
  const selectedRef = useRef(selected)
  const orbitPathRef = useRef(orbitPath)
  const footprintRef = useRef(showFootprint)
  onClickRef.current = onClick
  selectedRef.current = selected
  orbitPathRef.current = orbitPath
  footprintRef.current = showFootprint

  // 初始化 DeckGL。
  // onClick 走 ref:它若进入依赖数组,每次回调身份变化都会 finalize 整个 WebGL 上下文
  // 并重建 Deck(地图相机/瓦片缓存全丢),这里只在挂载时建一次。
  useEffect(() => {
    const gate = createFrameGate({ minInterval: 66 })
    gateRef.current = gate
    const deck = new Deck({
      canvas: canvasRef.current,
      views: getGlobeView(),
      initialViewState: {
        longitude: 116.4,
        latitude: 39.9,
        zoom: 1.8,
        minZoom: 0.3, // 允许拉远看 GEO 轨道
        maxZoom: 12,
        pitch: 10,
      },
      controller: true,
      layers: [],
      getTooltip,
      parameters: { clearColor: [4, 7, 16, 1] },
      useDevicePixels: Math.min(2, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1),
      onClick: (info) => {
        if (info.object?.lon != null) onClickRef.current?.(info.object)
      },
    })
    deckRef.current = deck
    window.__deck = deck // 调试用

    // 渲染循环:直接读 positionsRef + frameRef,每帧直推 deck.gl,不经 React
    // 限到 ~15fps:1.6 万个点位每帧重建图层是移动端卡顿的主因
    let raf
    const render = (t) => {
      const vs = deck.viewState || {}
      const cam = vs.globe || vs // GlobeView 的 viewState 按 viewId 嵌套
      const frame = frameRef.current
      // 闸门内部同时判断帧号/相机(0.01° 精度)与 66ms 节流,零字符串分配
      if (gate.shouldRender(frame, cam.longitude, cam.latitude, t)) {
        const sats = positionsRef.current || []
        const layers = buildSatelliteLayers({
          satellites: sats,
          selected: selectedRef.current,
          orbitPath: orbitPathRef.current,
          visibleGroups: visibleGroupsRef.current,
          showFootprint: footprintRef.current,
          frame, // 作为 updateTrigger
          camera: { lon: cam.longitude ?? 0, lat: cam.latitude ?? 0 },
        })
        deck.setProps({ layers })
      }
      raf = requestAnimationFrame(render)
    }
    raf = requestAnimationFrame(render)

    return () => {
      cancelAnimationFrame(raf)
      gateRef.current = null
      // deck.finalize() 会 finalize 所有图层实例,缓存必须清空,
      // 否则下次进入卫星模式会拿到已 finalize 的实例(deck assert(!internalState))
      try {
        deck.finalize()
      } finally {
        resetSatelliteLayerCache()
      }
    }
  }, [positionsRef, frameRef, visibleGroupsRef])

  // 分组开关/选中/轨道/覆盖圈变化 → 强制重绘。
  // 不用依赖数组读 visibleGroupsRef.current(可变值放进 deps 不可靠),
  // 改成每次渲染后比对签名,行为与原来一致且更稳。
  const redrawSigRef = useRef(null)
  useEffect(() => {
    const sig = [selected?.id ?? null, orbitPath, showFootprint, visibleGroupsRef.current]
    const prev = redrawSigRef.current
    if (
      !prev ||
      prev[0] !== sig[0] ||
      prev[1] !== sig[1] ||
      prev[2] !== sig[2] ||
      prev[3] !== sig[3]
    ) {
      redrawSigRef.current = sig
      gateRef.current?.invalidate()
    }
  })

  // 选中卫星 → 视角跟随:按轨道高度选缩放,让整个轨道椭圆可见
  // (近视角下轨道大圆看起来像切线,必须拉远到全地球视角)
  useEffect(() => {
    const deck = deckRef.current
    if (!deck || !selected) return
    const altKm = selected.alt / 1000
    let zoom
    if (altKm < 2000) zoom = 1.6       // LEO
    else if (altKm < 30000) zoom = 1.0 // MEO
    else zoom = 0.6                    // GEO
    const cur = deck.viewState?.globe || deck.viewState || {}
    deck.setProps({
      initialViewState: {
        ...cur,
        longitude: selected.lon,
        latitude: Math.max(-60, Math.min(60, selected.lat)),
        zoom,
        transitionDuration: 900,
      },
    })
  }, [selected?.id])

  return (
    <canvas
      ref={canvasRef}
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
    />
  )
}

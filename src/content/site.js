// 站点级文案:品牌与默认模块。
import { MODULES } from './modules.js'

export const SITE = Object.freeze({
  name: 'GeoPulse',
  logo: '🌐',
  // 顶栏副标题由菜单标签派生,保证它和五模块菜单永远一致
  tagline: MODULES.map((m) => m.label).join(' · '),
  // 进入站点时默认展示的模块,必须是 MODULES 里的 id
  defaultModule: 'typhoon',
})

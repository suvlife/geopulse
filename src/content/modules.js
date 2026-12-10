// 五模块菜单:全站唯一的模块清单(顶栏标签的顺序就是数组顺序)。
//
// id 是代码里的 mode 值:App.jsx、Legend.jsx 以及各 hooks 的启用条件都按它分支,
// 未知 id 会静默落到默认模块(台风)的分支上。所以增删或改名 id 必须同步这些分支,
// tests/content-structure.test.js 会校验两边一致。
const MODULE_LIST = [
  { id: 'typhoon', icon: '🌀', label: '台风' },
  { id: 'quake', icon: '🌍', label: '地震' },
  { id: 'flight', icon: '✈️', label: '航班' },
  { id: 'satellite', icon: '🛰', label: '卫星' },
  { id: 'ship', icon: '🚢', label: '船舶' },
]

// 冻结:配置是只读数据,运行时不许被改写
export const MODULES = Object.freeze(MODULE_LIST.map((m) => Object.freeze(m)))

export const MODULE_IDS = Object.freeze(MODULES.map((m) => m.id))

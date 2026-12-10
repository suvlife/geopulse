// 星座配色与中文名(参考 OrbitLive)。
//
// 单独成文件的原因:Legend / SatellitePanel 只需要这两张常量表,却原本从
// satelliteLayers.js 引入 —— 而后者顶层 import 了 @deck.gl/geo-layers(TileLayer)。
// ESM 静态导入会把整条依赖链拉进首屏 chunk,SatelliteGlobeLazy 的动态 import
// 就只剩组件本身那 2.9kB,懒加载等于白做(见 vite.config.js 的约束说明)。
// 这里保持零依赖,让 geo-layers 只经由卫星地球的懒加载 chunk 进入。

export const GROUP_COLORS = {
  starlink: [91, 192, 235],
  oneweb: [190, 132, 255],
  stations: [255, 255, 255],
  gps: [61, 220, 151],
  beidou: [255, 200, 60],
  glonass: [255, 140, 70],
  galileo: [150, 170, 255],
  iridium: [255, 105, 150],
  weather: [60, 230, 220],
  others: [160, 165, 185],
}

export const GROUP_LABELS = {
  starlink: '星链 Starlink',
  oneweb: '一网 OneWeb',
  stations: '空间站',
  gps: 'GPS',
  beidou: '北斗 BeiDou',
  glonass: '格洛纳斯 GLONASS',
  galileo: '伽利略 Galileo',
  iridium: '铱星 Iridium',
  weather: '气象 Weather',
  others: '其他 Others',
}

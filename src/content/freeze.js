// 配置数据一律深冻结:运行时不许被改写(与 modules.js / site.js 的约定一致)
export function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    Object.values(value).forEach(freezeDeep)
  }
  return value
}

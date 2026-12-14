// 船舶 AIS 重连退避的唯一事实来源（A-33）。
//
// 实际行为:第一次断开约 3 秒后重连,每次 ×1.5,第 6 次的等待约 22.8 秒;
// 连续失败超过 SHIP_RETRY_LIMIT(6)次切到演示数据,之后要手动 ⟳ 才会重连。
// 文案(src/content/sources.js、HelpPanel)与 useShips 都从这里取数,避免再次漂移。
// 注意:Worker 侧 AISHub 连接上游的策略是另一套(2s 起、30s 上限),不要混用。
export const SHIP_RETRY_INITIAL_MS = 3000
export const SHIP_RETRY_FACTOR = 1.5
export const SHIP_RETRY_LIMIT = 6
// 第 6 次约 22781ms;取 22800 作为可读上限,文案写“约 22.8 秒”
export const SHIP_RETRY_MAX_MS = 22800

export function shipRetryDelayMs(attempt) {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  return Math.min(SHIP_RETRY_MAX_MS, SHIP_RETRY_INITIAL_MS * SHIP_RETRY_FACTOR ** (n - 1))
}

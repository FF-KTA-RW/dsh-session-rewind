/**
 * 会话截断 — 共享标记常量。
 *
 * 前缀既写进 `compaction/summary.summary`，也是客户端识别「这条折叠行是截断
 * 而不是压缩」的唯一依据。Host 从本文件导入；Client bundle 无法 import 本文件，
 * 因此 client.js 内嵌同一字面量，并由 test/marker.test.mjs 断言两边完全一致。
 */

/** 截断摘要的固定前缀（含结尾空格）。 */
export const TRUNCATE_SUMMARY_PREFIX = '[session-rewind] '

/**
 * 判断一段摘要文本是否来自本插件的截断。
 * @param {unknown} text 摘要文本
 * @returns {boolean} 命中前缀时为 true
 */
export function isTruncateSummary(text) {
  return typeof text === 'string' && text.startsWith(TRUNCATE_SUMMARY_PREFIX)
}
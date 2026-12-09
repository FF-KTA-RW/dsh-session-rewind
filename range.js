/**
 * 会话截断 — surface 区间选择（纯函数，无外部依赖）。
 *
 * 只做三件事：把「第几条消息」换算成 surface 节点 seq、避开 system prompt、
 * 把端点退到不会拆散工具调用配对的平衡切点。真正的写入在 truncate.js。
 */

/** 被 system prompt 保护的节点类型：surface 首个该类型节点永远不进截断区间。 */
const SYSTEM_TYPE = 'system/message'

/**
 * 按 surface 顺序计算每个切点的工具调用配对平衡。
 *
 * 切点 `i` 表示「第 i 个节点之前」，共 N+1 个切点；只有 in-progress 工具调用
 * 计数为 0 的切点才是平衡切点，在此处截断才不会把一次 tool/call 与它的
 * tool/result 拆到两侧。
 * @param {readonly number[]} nodes 当前 surface 节点 seq，按模型可见顺序
 * @param {(seq: number) => { type?: string, data?: any } | undefined} eventAt 按 seq 读取会话事件
 * @returns {boolean[]} 长度为 nodes.length + 1 的切点平衡表
 * @throws {Error} surface 中出现了没有配对调用的 tool/result（surface 已损坏）
 */
export function computeCutBalance(nodes, eventAt) {
  /** @type {boolean[]} */
  const cuts = [true]
  let inProgress = 0
  for (const seq of nodes) {
    const event = eventAt(seq)
    let delta = 0
    if (event !== undefined && event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'tool-call') delta += 1
      }
    } else if (event !== undefined && event.type === 'tool/result') {
      delta = -1
    }
    inProgress += delta
    if (inProgress < 0) {
      throw new Error(`surface 在 seq ${seq} 处出现没有配对调用的 tool/result，surface 可能已损坏`)
    }
    cuts.push(inProgress === 0)
  }
  return cuts
}

/**
 * 选出要截断的 surface 区间。
 *
 * 规则：
 * - 起点永远是 surface 上第一个非 `system/message` 节点，system prompt 永不被覆盖
 * - 终点由 `uptoSeq` 决定；省略时取 surface 尾节点（即「截断全部」）
 * - 终点若不在平衡切点上，向前回退到最近的平衡切点
 * - 起点若不在平衡切点上，向后推进到最近的平衡切点
 * - 回退/推进后若区间为空或端点仍不平衡，返回 null（宁可不截，也不截坏）
 * @param {{ nodes: readonly number[], eventAt: (seq: number) => ({ type?: string, data?: any } | undefined), uptoSeq?: number }} input
 * @returns {{ start: number, end: number, startIdx: number, endIdx: number, shadowedSeqs: number[] } | null}
 */
export function selectTruncateRange(input) {
  const { nodes, eventAt, uptoSeq } = input
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  const cuts = computeCutBalance(nodes, eventAt)

  let startIdx = 0
  while (startIdx < nodes.length) {
    const event = eventAt(nodes[startIdx])
    if (event === undefined || event.type !== SYSTEM_TYPE) break
    startIdx += 1
  }
  if (startIdx >= nodes.length) return null

  let endIdx
  if (uptoSeq === undefined) {
    endIdx = nodes.length - 1
  } else {
    endIdx = nodes.indexOf(uptoSeq)
    if (endIdx === -1) return null
  }
  if (endIdx < startIdx) return null

  while (endIdx > startIdx && cuts[endIdx + 1] !== true) endIdx -= 1
  if (cuts[endIdx + 1] !== true) return null

  while (startIdx < endIdx && cuts[startIdx] !== true) startIdx += 1
  if (cuts[startIdx] !== true) return null

  return {
    start: nodes[startIdx],
    end: nodes[endIdx],
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
  }
}

/** 用法说明文案，命令与工具共用一处。 */
export const REWIND_USAGE = '用法：/rewind（截断全部）或 /rewind --upto <seq>（截断到指定位置）'

/**
 * 解析 `/rewind` 的参数。
 * @param {unknown} rawInput 命令名之后的原始输入
 * @returns {{ uptoSeq: number | undefined } | { error: string }}
 */
export function parseRewindArgs(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text === '') return { uptoSeq: undefined }
  const match = /^--upto\s+(\d+)$/u.exec(text)
  if (match === null) return { error: REWIND_USAGE }
  const uptoSeq = Number(match[1])
  if (!Number.isSafeInteger(uptoSeq) || uptoSeq < 0) return { error: REWIND_USAGE }
  return { uptoSeq }
}
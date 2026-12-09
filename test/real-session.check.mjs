/**
 * 用真实的 dsh-session 校验器跑一遍截断事务。
 *
 * 单元测试用的是假 Session，不校验事件载荷；本脚本直接构造真实 `Session`，
 * 让 `append` 走到生产校验路径（surface 标记、sourceEventSeqs 覆盖、JSON 可序列化、
 * compact-checkpoint 来源等），确保写入的形状真的能被宿主接受。
 *
 * 不属于 `npm test`：它需要 DSH 的 Electron 运行时（以 Node 模式启动），
 * 并通过 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` 定位宿主，故不纳入 CI。
 * 在 DSH 注入的 shell 环境里执行：
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/real-session.check.mjs
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { selectTruncateRange } from '../range.js'
import { truncateSession, isTruncateCheckpointEvent } from '../truncate.js'
import { buildRecallResponse, listTruncations } from '../recall.js'

const require = createRequire(import.meta.url)
const anchor = process.env.DSH_INSTALL_DIR
assert.ok(anchor, 'DSH_INSTALL_DIR 未设置，无法定位 @deepseek-ai/dsh-session')

const entry = require.resolve('@deepseek-ai/dsh-session', { paths: [anchor] })
const { Session } = await import(pathToFileURL(entry).href)
assert.equal(typeof Session?.create, 'function', '没能从 dsh-session 取到 Session.create')

/** 造一个全新会话并写入一段历史。 */
function buildSession() {
  const session = Session.create(`verify-${Date.now()}`)

  session.append('system/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'sys-1',
      role: 'system',
      content: [{ type: 'text', text: '你是助手。' }],
      source: { kind: 'system-prompt' },
    },
  }, { surfaceOp: 'append' })

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: 'u-1',
    role: 'user',
    content: [{ type: 'text', text: '第一个问题' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-1',
      role: 'assistant',
      content: [{ type: 'text', text: '第一个回答' }],
      source: { kind: 'model', provider: 'verify', model: 'verify' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: 'completed' })

  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', {
    id: 'u-2',
    role: 'user',
    content: [{ type: 'text', text: '第二个问题' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: {
      id: 'a-2',
      role: 'assistant',
      content: [{ type: 'text', text: '第二个回答' }],
      source: { kind: 'model', provider: 'verify', model: 'verify' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: 'completed' })

  return session
}

// ── 1. 写入前：surface 完整 ──────────────────────────────────────────
const session = buildSession()
const beforeNodes = [...session.surface.nodes]
const beforeSeq = session.seq
assert.equal(beforeNodes.length, 5, `期望 5 个 surface 节点，实际 ${beforeNodes.length}`)

// ── 2. 选出区间并执行截断（走真实校验） ──────────────────────────────
const range = selectTruncateRange({
  nodes: beforeNodes,
  eventAt: seq => session.eventAt(seq),
})
assert.notEqual(range, null, '真实会话上应能选出可截断区间')
assert.equal(range.start, beforeNodes[1], '起点必须是 system prompt 之后')

const result = truncateSession({
  session,
  range,
  shadowedTokenCount: 42,
  sourceCommandId: 'verify-cmd',
})
assert.equal(session.seq, beforeSeq + 4, '应成功写入四条事件')

// ── 3. 截断后：surface 收缩，日志保留 ────────────────────────────────
const afterNodes = [...session.surface.nodes]
assert.equal(afterNodes.length, 2, `截断后 surface 应只剩 system + 检查点，实际 ${afterNodes.length}`)
assert.equal(afterNodes[0], beforeNodes[0], 'system prompt 必须仍在 node 0')
assert.equal(afterNodes[1], result.checkpointSeq, '检查点占据被覆盖区间的位置')

// 被覆盖的节点必须仍能在日志里读到原文（这正是「历史保留」）
for (const seq of range.shadowedSeqs) {
  const event = session.eventAt(seq)
  assert.notEqual(event, undefined, `被截断节点 seq ${seq} 必须仍在日志里`)
}
assert.equal(session.seq, beforeSeq + 4, '日志只增不减')

// ── 4. 检查点确实是 compact-checkpoint 来源（客户端渲染的前提） ───────
const checkpoint = session.eventAt(result.checkpointSeq)
assert.equal(checkpoint.data.source.kind, 'compact-checkpoint')

// ── 5. 找回工具能在真实日志上工作 ────────────────────────────────────
const events = Array.from({ length: session.seq }, (_, seq) => session.eventAt(seq))
const surfaceSeqs = new Set(session.surface.nodes)
const truncations = listTruncations(events)
assert.equal(truncations.length, 1, '应能识别出一次截断')
assert.deepEqual([...truncations[0].shadowedSeqs], [...range.shadowedSeqs])

const deriveMessage = event => session.deriveEventMessage(event)

// 状态清单
const status = buildRecallResponse({ events, surfaceSeqs, truncations, deriveMessage, args: {} })
assert.equal(status.mode, 'status')
assert.ok(status.text.includes('共 1 次截断'), `状态清单未报告截断次数：${status.text}`)

// 关键词检索
const searched = buildRecallResponse({
  events, surfaceSeqs, truncations, deriveMessage, args: { query: '第一个' },
})
assert.equal(searched.mode, 'search')
assert.equal(searched.matched, 2, '两条被截断的消息都含「第一个」')
assert.ok(searched.text.includes('第一个问题'))
assert.ok(searched.text.includes('第一个回答'))

// 用户关心的「越界不再静默回退」：不存在的关键词必须明确报无匹配
const miss = buildRecallResponse({
  events, surfaceSeqs, truncations, deriveMessage, args: { query: '不存在的词' },
})
assert.equal(miss.matched, 0)
assert.ok(miss.text.includes('未匹配到任何内容'))

// OR 与通配符
const orQuery = buildRecallResponse({
  events, surfaceSeqs, truncations, deriveMessage, args: { query: '第一个问题|第二个问题' },
})
assert.equal(orQuery.matched, 2)

// cursor 展开（用第一条命中消息的 seq）
const anchorSeq = truncations[0].shadowedSeqs[0]
const expanded = buildRecallResponse({
  events, surfaceSeqs, truncations, deriveMessage, args: { cursor: String(anchorSeq), before: 0, after: 1 },
})
assert.equal(expanded.mode, 'expand')
assert.ok(expanded.text.includes('← 定位点'))

// ── 6. 已截断到只剩检查点时，再次截断应被护栏拒绝 ────────────────────
const second = selectTruncateRange({
  nodes: [...session.surface.nodes],
  eventAt: seq => session.eventAt(seq),
})
assert.notEqual(second, null, '区间选择本身仍会返回一个单节点区间')
assert.equal(second.shadowedSeqs.length, 1, '只剩 system + 检查点')
assert.equal(
  isTruncateCheckpointEvent(session.eventAt(second.shadowedSeqs[0])),
  true,
  '重复截断的护栏应能识别出「唯一的节点就是上一次的检查点」',
)

console.log('real-session.check.mjs: OK')
console.log('--- 截断后 surface ---')
console.log(JSON.stringify(afterNodes))
console.log('--- 状态清单 ---')
console.log(status.text)
console.log('--- 关键词检索 ---')
console.log(searched.text)
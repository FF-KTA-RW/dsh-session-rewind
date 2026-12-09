import assert from 'node:assert/strict'
import {
  computeCutBalance,
  parseRewindArgs,
  selectTruncateRange,
} from '../range.js'

/** 造一个最小事件读取器：seq -> 事件。 */
function reader(events) {
  return seq => events.get(seq)
}

/** 一条 assistant 消息，带 n 个 tool-call 块。 */
function assistant(seq, toolCalls = 0) {
  const content = []
  for (let i = 0; i < toolCalls; i += 1) content.push({ type: 'tool-call', callId: `c${seq}-${i}`, name: 'x', argsRaw: '{}' })
  if (toolCalls === 0) content.push({ type: 'text', text: 'ok' })
  return [seq, { type: 'assistant/message', data: { message: { content } } }]
}

function toolResult(seq) {
  return [seq, { type: 'tool/result', data: { message: { content: [] } } }]
}

function user(seq) {
  return [seq, { type: 'user/message', data: { content: [] } }]
}

function system(seq) {
  return [seq, { type: 'system/message', data: { message: { content: [] } } }]
}

// ── computeCutBalance ────────────────────────────────────────────────
{
  const events = new Map([system(0), user(1), assistant(2, 1), toolResult(3), assistant(4)])
  const cuts = computeCutBalance([0, 1, 2, 3, 4], reader(events))
  assert.equal(cuts.length, 6, '切点数应为节点数 + 1')
  assert.deepEqual(cuts, [true, true, true, false, true, true], '工具调用跨越的切点必须不平衡')
}

{
  // 没有工具调用时所有切点平衡
  const events = new Map([system(0), user(1), assistant(2)])
  assert.deepEqual(computeCutBalance([0, 1, 2], reader(events)), [true, true, true, true])
}

{
  // 没有配对调用的 tool/result 视为 surface 损坏
  const events = new Map([system(0), user(1), toolResult(2)])
  assert.throws(() => computeCutBalance([0, 1, 2], reader(events)), /surface 可能已损坏/u)
}

// ── selectTruncateRange：基础 ────────────────────────────────────────
{
  const events = new Map([system(0), user(1), assistant(2), user(3), assistant(4)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3, 4], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.start, 1, '起点必须是第一个非 system 节点')
  assert.equal(range.end, 4, '省略 uptoSeq 时截断到 surface 尾')
  assert.deepEqual(range.shadowedSeqs, [1, 2, 3, 4], 'system prompt 永不被覆盖')
}

{
  // uptoSeq 指定终点
  const events = new Map([system(0), user(1), assistant(2), user(3), assistant(4)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3, 4], eventAt: reader(events), uptoSeq: 2 })
  assert.notEqual(range, null)
  assert.equal(range.start, 1)
  assert.equal(range.end, 2)
  assert.deepEqual(range.shadowedSeqs, [1, 2])
}

// ── selectTruncateRange：不可截断的情形 ──────────────────────────────
{
  // 只有 system prompt
  const events = new Map([system(0)])
  assert.equal(selectTruncateRange({ nodes: [0], eventAt: reader(events) }), null)
}

{
  // uptoSeq 落在 system prompt 上（区间为空）
  const events = new Map([system(0), user(1)])
  assert.equal(selectTruncateRange({ nodes: [0, 1], eventAt: reader(events), uptoSeq: 0 }), null)
}

{
  // uptoSeq 不在 surface 上
  const events = new Map([system(0), user(1)])
  assert.equal(selectTruncateRange({ nodes: [0, 1], eventAt: reader(events), uptoSeq: 99 }), null)
}

{
  // 空 surface
  assert.equal(selectTruncateRange({ nodes: [], eventAt: () => undefined }), null)
}

// ── selectTruncateRange：平衡回退 ────────────────────────────────────
{
  // 尾节点是一个带未完成工具调用的 assistant：终点必须回退到平衡切点
  const events = new Map([system(0), user(1), assistant(2), assistant(3, 1)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.end, 2, '终点回退到工具调用之前的平衡切点')
  assert.deepEqual(range.shadowedSeqs, [1, 2])
}

{
  // 起点之前的切点由构造保证平衡：只有 system 节点头在其前，它们不改变进行中计数。
  // surface: system(0), assistant(1)带1个工具调用, tool/result(2), assistant(3)
  // 切点:   cuts[0]=T cuts[1]=T cuts[2]=F cuts[3]=T cuts[4]=T
  const events = new Map([system(0), assistant(1, 1), toolResult(2), assistant(3)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.start, 1, '起点是第一个非 system 节点')
  assert.equal(range.end, 3, '尾部切点平衡，不回退')
  assert.deepEqual(range.shadowedSeqs, [1, 2, 3], '区间整体覆盖一次完整工具调用')
}

{
  // 终点回退后与起点重合且该点不平衡：拒绝截断
  // surface: assistant(0)带1个工具调用（无 system 头）
  const events = new Map([assistant(0, 1)])
  assert.equal(selectTruncateRange({ nodes: [0], eventAt: reader(events) }), null)
}

// ── parseRewindArgs ──────────────────────────────────────────────────
{
  assert.deepEqual(parseRewindArgs(''), { uptoSeq: undefined })
  assert.deepEqual(parseRewindArgs('   '), { uptoSeq: undefined })
  assert.deepEqual(parseRewindArgs('--upto 12'), { uptoSeq: 12 })
  assert.deepEqual(parseRewindArgs('  --upto   7  '), { uptoSeq: 7 })
  assert.deepEqual(parseRewindArgs('--upto 0'), { uptoSeq: 0 })
  assert.ok('error' in parseRewindArgs('--upto'))
  assert.ok('error' in parseRewindArgs('--upto abc'))
  assert.ok('error' in parseRewindArgs('--upto -1'))
  assert.ok('error' in parseRewindArgs('garbage'))
  assert.deepEqual(parseRewindArgs(undefined), { uptoSeq: undefined }, '非字符串输入按无参数处理，即截断全部')
}

console.log('range.test.mjs: OK')
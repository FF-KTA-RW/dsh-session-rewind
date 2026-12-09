import assert from 'node:assert/strict'
import {
  buildTruncateText,
  findOpenTurn,
  isCompactionLocked,
  isTruncateCheckpointEvent,
  truncateSession,
} from '../truncate.js'
import { TRUNCATE_SUMMARY_PREFIX } from '../marker.js'

/** 记录每次 append 的假 Session；seq 从 0 递增。 */
function fakeSession({ failOn = undefined, seed = 4 } = {}) {
  // 预置若干事件，保证被截断节点的 seq 一定先于本次新写入的事件。
  const log = Array.from({ length: seed }, (_, seq) => ({ type: 'user/message', seq, data: {} }))
  const appends = []
  const session = {
    log,
    appends,
    get seq() { return log.length },
    eventAt(seq) { return log[seq] },
    append(type, data, opts) {
      if (failOn === type) throw new Error(`append ${type} 刻意失败`)
      const seq = log.length
      const event = { type, seq, data, ...opts === undefined ? {} : opts }
      log.push(event)
      appends.push({ type, seq, data, opts })
      return event
    },
  }
  return session
}

/** 构造一次合法的截断输入。 */
function rangeInput() {
  return { start: 1, end: 3, shadowedSeqs: [1, 2, 3] }
}

// ── buildTruncateText ────────────────────────────────────────────────
{
  const text = buildTruncateText(3, 120)
  assert.ok(text.startsWith(TRUNCATE_SUMMARY_PREFIX), '说明文本必须带截断前缀')
  assert.ok(text.includes('3 条'), '说明文本应包含被截断条数')
  assert.ok(text.includes('120 tokens'), '说明文本应包含 token 估算')
  assert.ok(text.includes('session_rewind_recall'), '说明文本应提示找回工具')
}

// ── truncateSession：正常路径 ────────────────────────────────────────
{
  const session = fakeSession()
  const result = truncateSession({
    session,
    range: rangeInput(),
    shadowedTokenCount: 120,
    sourceCommandId: 'cmd-1',
  })

  assert.deepEqual(
    session.appends.map(item => item.type),
    ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'],
    '四处写入的顺序必须固定',
  )

  const [startAppend, summaryAppend, messageAppend, endAppend] = session.appends

  assert.equal(startAppend.data.turn, null, '手动截断是回合外事务')
  assert.equal(startAppend.data.sourceCommandId, 'cmd-1')
  assert.equal(summaryAppend.data.shadowedTokenCount, 120)
  assert.deepEqual(summaryAppend.data.shadowedSeqs, [1, 2, 3])
  assert.deepEqual(summaryAppend.data.shadowedRange, { start: 1, end: 3 })

  assert.deepEqual(
    messageAppend.opts.surfaceOp,
    { op: 'replace', startSeq: 1, endSeq: 3 },
    '替换区间必须与选中区间一致',
  )
  assert.equal(messageAppend.data.source.kind, 'compact-checkpoint', '来源标记决定客户端能否渲染')
  assert.equal(messageAppend.data.source.compactionId, startAppend.data.compactionId)

  // sourceEventSeqs 必须完整覆盖全部被覆盖节点
  const cited = messageAppend.opts.sourceEventSeqs
  assert.ok(cited.includes(startAppend.seq), '必须引用 compaction/start')
  assert.ok(cited.includes(summaryAppend.summarySeq ?? summaryAppend.seq), '必须引用 compaction/summary')
  for (const seq of [1, 2, 3]) assert.ok(cited.includes(seq), `必须完整覆盖被截断节点 ${seq}`)
  assert.equal(new Set(cited).size, cited.length, '引用不得重复')

  assert.equal(endAppend.data.error, undefined, '成功路径的 end 不带 error')
  assert.equal(result.shadowedSeqCount ?? result.shadowedSeqs.length, 3)
  assert.equal(result.endSeq, endAppend.seq)
  assert.equal(session.log.length, 8, '4 条预置 + 4 条新增')
}

// ── truncateSession：失败必须释放锁 ──────────────────────────────────
{
  const session = fakeSession({ failOn: 'user/message' })
  assert.throws(
    () => truncateSession({ session, range: rangeInput(), shadowedTokenCount: 10 }),
    /user\/message 刻意失败/u,
  )
  assert.deepEqual(
    session.appends.map(item => item.type),
    ['compaction/start', 'compaction/summary', 'compaction/end'],
    '写入 start 后失败必须补写 end',
  )
  const endAppend = session.appends.at(-1)
  assert.ok(typeof endAppend.data.error === 'string' && endAppend.data.error.length > 0, 'end 必须记录失败原因')
  assert.equal(endAppend.data.compactionId, session.appends[0].data.compactionId, 'end 必须与 start 同 id')
}

{
  // summary 就失败：仍要补 end
  const session = fakeSession({ failOn: 'compaction/summary' })
  assert.throws(() => truncateSession({ session, range: rangeInput(), shadowedTokenCount: 10 }))
  assert.deepEqual(session.appends.map(item => item.type), ['compaction/start', 'compaction/end'])
}

{
  // end 自身失败：不得再写第二个 end
  const session = fakeSession({ failOn: 'compaction/end' })
  assert.throws(() => truncateSession({ session, range: rangeInput(), shadowedTokenCount: 10 }))
  assert.equal(
    session.appends.filter(item => item.type === 'compaction/end').length,
    0,
    'append 在写入前就抛出，因此没有多余的 end',
  )
}

// ── findOpenTurn ─────────────────────────────────────────────────────
{
  const idle = {
    seq: 2,
    eventAt: seq => [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }][seq],
  }
  assert.equal(findOpenTurn(idle), null)
}
{
  const busy = { seq: 1, eventAt: seq => [{ type: 'turn/start', data: { turn: 2 } }][seq] }
  assert.equal(findOpenTurn(busy), 2)
}
{
  assert.equal(findOpenTurn({ seq: 0, eventAt: () => undefined }), null, '空日志视为空闲')
}

// ── isCompactionLocked ───────────────────────────────────────────────
{
  const paired = {
    seq: 2,
    eventAt: seq => [{ type: 'compaction/start' }, { type: 'compaction/end' }][seq],
  }
  assert.equal(isCompactionLocked(paired), false, '已配对则锁未占用')
}
{
  const open = { seq: 1, eventAt: seq => [{ type: 'compaction/start' }][seq] }
  assert.equal(isCompactionLocked(open), true, '未配对的开标记占用锁')
}
{
  // 开标记在 end-seed 之前：属于已结束的生命周期
  const seeded = {
    seq: 2,
    eventAt: seq => [{ type: 'compaction/start' }, { type: 'session/end-seed' }][seq],
  }
  assert.equal(isCompactionLocked(seeded), false, 'end-seed 之前的开标记不算占用')
}

// ── isTruncateCheckpointEvent ────────────────────────────────────────
{
  const checkpoint = {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
    data: {
      source: { kind: 'compact-checkpoint', compactionId: 'abc' },
      content: [{ type: 'text', text: buildTruncateText(3, 10) }],
    },
  }
  assert.equal(isTruncateCheckpointEvent(checkpoint), true, '本插件的检查点应被识别')

  // 普通追加消息不是检查点
  assert.equal(isTruncateCheckpointEvent({ ...checkpoint, surfaceOp: 'append' }), false)
  assert.equal(isTruncateCheckpointEvent({ ...checkpoint, surfaceOp: undefined }), false)

  // 宿主的压缩检查点：来源相同但正文格式不同，不能误判
  const hostCompaction = {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
    data: {
      source: { kind: 'compact-checkpoint', compactionId: 'abc' },
      content: [{ type: 'text', text: '以下是此前对话的摘要……' }],
    },
  }
  assert.equal(isTruncateCheckpointEvent(hostCompaction), false, '不得把宿主的压缩检查点当成本插件标记')

  // 非 user/message 与非检查点来源
  assert.equal(isTruncateCheckpointEvent({ ...checkpoint, type: 'assistant/message' }), false)
  assert.equal(isTruncateCheckpointEvent({ ...checkpoint, data: { ...checkpoint.data, source: { kind: 'user' } } }), false)
  assert.equal(isTruncateCheckpointEvent(undefined), false)
}

console.log('truncate.test.mjs: OK')
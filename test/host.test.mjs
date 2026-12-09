import assert from 'node:assert/strict'
import { apply, Config, inject, name, resolveDescriptionLanguage } from '../index.js'
import { TRUNCATE_SUMMARY_PREFIX } from '../marker.js'

const ZH_DESCRIPTION = '在不删除会话历史记录的情况下，截断较旧的对话上下文'
const EN_DESCRIPTION = 'Truncate older conversation context without deleting session history'

/**
 * 造一个能承接 /rewind 的假会话：surface 按 surfaceOp 折叠（与宿主同语义），append 真实落日志。
 * @param {object[]} seed 预置事件
 */
function fakeAgentSession(seed) {
  const log = seed.map((event, seq) => ({ seq, time: Date.now(), ...event }))
  const SURFACE_TYPES = ['system/message', 'user/message', 'assistant/message', 'tool/result']
  const surfaceNodes = () => {
    const nodes = []
    for (const event of log) {
      if (!SURFACE_TYPES.includes(event.type)) continue
      const op = event.surfaceOp
      if (op === undefined || op === 'append') {
        nodes.push(event.seq)
        continue
      }
      const startIdx = nodes.indexOf(op.startSeq)
      const endIdx = nodes.indexOf(op.endSeq)
      if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
        nodes.push(event.seq)
        continue
      }
      nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    }
    return nodes
  }
  return {
    log,
    get seq() { return log.length },
    get surface() { return { nodes: surfaceNodes() } },
    eventAt(seq) { return log[seq] },
    deriveEventMessage(event) {
      if (event.type === 'user/message' || event.type === 'assistant/message') return event.data.message
      return null
    },
    append(type, data, opts) {
      const event = { type, seq: log.length, time: Date.now(), data, ...opts === undefined ? {} : opts }
      log.push(event)
      return event
    },
  }
}

/** 造一个最小的 ctx：记录注册内容。 */
function fakeCtx() {
  const commands = []
  const tools = []
  return {
    commands,
    tools,
    ctx: {
      commands: { register: definition => { commands.push(definition); return () => {} } },
      get: key => (key === 'tools'
        ? { register: definition => { tools.push(definition); return () => {} } }
        : undefined),
    },
  }
}

/** 一个已有一轮对话的会话（种子事件必须带 surfaceOp: 'append'，否则不算对话）。 */
function seededSession() {
  return fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'system' }] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: '你好' }] } } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text: '你好呀' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
  ])
}

// ── 注册面 ───────────────────────────────────────────────────────────
{
  assert.equal(name, 'session-rewind')
  assert.deepEqual(inject, ['commands'], '只硬依赖命令注册表')
  assert.ok(Config === undefined || typeof Config === 'object', 'Config 只能省略或是 schema 对象')

  const { ctx, commands, tools } = fakeCtx()
  apply(ctx, {})

  assert.equal(commands.length, 1, '应注册一个命令')
  assert.equal(commands[0].name, 'rewind', '命令名必须是 rewind')
  assert.ok(typeof commands[0].description === 'string' && commands[0].description.length > 0)

  assert.equal(tools.length, 1, '应注册一个找回工具')
  assert.equal(tools[0].name, 'session_rewind_recall')
  assert.equal(typeof tools[0].output.render, 'function')
  assert.equal(tools[0].output.schema.type, 'string')
  assert.equal(tools[0].parameters.type, 'object')

  // 新能力必须在 schema 里对模型可见
  const props = tools[0].parameters.properties
  for (const key of ['query', 'from', 'to', 'scope', 'cursor', 'before', 'after', 'offset', 'limit']) {
    assert.ok(props[key] !== undefined, `工具参数缺少 ${key}`)
  }
  assert.deepEqual(props.scope.enum, ['truncated', 'all'])

  // 工具说明要告诉模型可以批量调用
  assert.ok(
    tools[0].description.includes('several times in the same turn'),
    '工具说明应提示可以在一轮内多次调用',
  )
}

// ── 指令描述语言 ─────────────────────────────────────────────────────
{
  assert.equal(resolveDescriptionLanguage({ descriptionLanguage: 'zh' }), 'zh')
  assert.equal(resolveDescriptionLanguage({ descriptionLanguage: 'en' }), 'en')

  // auto 依据宿主进程的区域设置，按同一规则推导期望值
  let expected = 'en'
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) expected = 'zh'
  } catch {
    expected = 'en'
  }
  assert.equal(resolveDescriptionLanguage({}), expected, 'auto 应跟随宿主区域设置')
  assert.equal(resolveDescriptionLanguage(undefined), expected)

  const zhCtx = fakeCtx()
  apply(zhCtx.ctx, { descriptionLanguage: 'zh' })
  assert.equal(zhCtx.commands[0].description, ZH_DESCRIPTION, '显式 zh 时必须用中文描述')

  const enCtx = fakeCtx()
  apply(enCtx.ctx, { descriptionLanguage: 'en' })
  assert.equal(enCtx.commands[0].description, EN_DESCRIPTION, '显式 en 时必须用英文描述')
}

// ── /rewind 正常路径 ─────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()
  const before = session.seq

  const result = await commands[0].handler({
    agent: { session },
    rawInput: '',
    commandId: 'cmd-1',
  })

  assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)
  assert.ok(result.text.includes('条内容'), '结果应报告被截断条数')
  assert.equal(session.seq, before + 4, '应写入 start/summary/替换消息/end 四条事件')

  const types = session.log.slice(before).map(event => event.type)
  assert.deepEqual(types, ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])

  const summary = session.log[before + 1]
  assert.ok(summary.data.summary[0].text.startsWith(TRUNCATE_SUMMARY_PREFIX))

  const replacement = session.log[before + 2]
  assert.deepEqual(replacement.surfaceOp.op, 'replace')
  assert.equal(replacement.surfaceOp.startSeq, 2, '起点是第一个非 system 节点')
  assert.equal(replacement.surfaceOp.endSeq, 3, '终点是 surface 尾节点')
}

// ── /rewind 拒绝路径 ─────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})

  const busy = fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [] } } },
  ])
  const busyResult = await commands[0].handler({ agent: { session: busy }, rawInput: '', commandId: 'c' })
  assert.equal(busyResult.kind, 'error')
  assert.ok(busyResult.text.includes('回合仍在进行'))

  const idle = seededSession()
  const compaction = fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [] } } },
    { type: 'compaction/start', data: {} },
  ])
  const lockedResult = await commands[0].handler({ agent: { session: compaction }, rawInput: '', commandId: 'c' })
  assert.equal(lockedResult.kind, 'error')
  assert.ok(lockedResult.text.includes('压缩正在进行'))

  const badArgs = await commands[0].handler({ agent: { session: idle }, rawInput: '--upto', commandId: 'c' })
  assert.equal(badArgs.kind, 'error')
  assert.ok(badArgs.text.includes('用法'))

  const onlySystem = fakeAgentSession([{ type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } }])
  const emptyResult = await commands[0].handler({ agent: { session: onlySystem }, rawInput: '', commandId: 'c' })
  assert.equal(emptyResult.kind, 'error')
  assert.ok(emptyResult.text.includes('没有可截断的内容'))
}

// ── 重复截断护栏 ─────────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()

  const first = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c1' })
  assert.equal(first.kind, 'success')

  const second = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c2' })
  assert.equal(second.kind, 'error', '已截断到最新位置时不应再次写入')
  assert.ok(second.text.includes('没有更多可截断的内容'), `实际提示：${second.text}`)
  assert.equal(
    session.log.filter(event => event.type === 'compaction/start').length,
    1,
    '被护栏拒绝时不得留下第二条 start',
  )
}

// ── 找回工具：状态 / 检索 / 展开 ─────────────────────────────────────
{
  const { ctx, tools } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()

  // 1. 尚未截断：状态清单说明没有截断
  const before = String(await tools[0].execute({}, { agent: { session } }))
  assert.ok(before.includes('没有发生过截断'), `实际：${before}`)
  assert.ok(before.includes('历史消息共'), '状态清单要报历史规模')

  // 2. 执行一次截断
  const { ctx: ctx2, commands } = fakeCtx()
  apply(ctx2, {})
  await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'cmd-1' })

  // 3. 状态清单报告次数与时间
  const status = String(await tools[0].execute({}, { agent: { session } }))
  assert.ok(status.includes('共 1 次截断'), `实际：${status}`)
  assert.ok(status.includes('第 1 次'), '应逐条列出每次截断')

  // 4. 关键词检索能读回被截断的原文
  const searched = String(await tools[0].execute({ query: '你好' }, { agent: { session } }))
  assert.ok(searched.includes('你好'), '应能读回用户消息原文')
  assert.ok(searched.includes('你好呀'), '应能读回助手消息原文')
  assert.ok(searched.includes('[#'), '结果必须带稳定的 #seq')

  // 5. 无匹配必须明说，不得静默回退
  const miss = String(await tools[0].execute({ query: '绝对不存在的词' }, { agent: { session } }))
  assert.ok(miss.includes('未匹配到任何内容'), `实际：${miss}`)

  // 6. 分页
  const paged = String(await tools[0].execute({ query: '你好', limit: 1 }, { agent: { session } }))
  assert.ok(paged.includes('还有'), '应提示还有未显示内容')

  // 7. cursor 展开
  const expanded = String(await tools[0].execute(
    { cursor: '2', before: 1, after: 1, scope: 'all' },
    { agent: { session } },
  ))
  assert.ok(expanded.includes('← 定位点'), `实际：${expanded}`)

  // 8. 非法时间必须报错
  const badTime = String(await tools[0].execute({ from: '昨天' }, { agent: { session } }))
  assert.ok(badTime.includes('无法识别的时间'), `实际：${badTime}`)

  // 9. 无 agent 时降级
  assert.ok(String(await tools[0].execute({}, {})).includes('找不到发起调用的会话'))
}

console.log('host.test.mjs: OK')
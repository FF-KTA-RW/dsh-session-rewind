import assert from 'node:assert/strict'
import {
  boundText,
  buildRecallResponse,
  collectCandidates,
  compileQuery,
  formatTime,
  formatTimeBound,
  listTruncations,
  matchesQuery,
  parseTimeBound,
  renderContent,
} from '../recall.js'
import { TRUNCATE_SUMMARY_PREFIX } from '../marker.js'

// 固定基准时间，保证断言与运行时刻无关。
// 用本地时间构造而不是写死时区偏移：这些断言里凡是「格式化后应当显示成什么」
// 都走本地时区，若基准写死 +08:00，在 UTC 的 CI runner 上会整体差 8 小时。
const NOW = new Date(2026, 10, 30, 21, 0, 0, 0).getTime()
const HOUR = 3_600_000

/** 造一条 compaction/summary 事件。 */
function summaryEvent(seq, { compactionId = `c${seq}`, text, shadowedSeqs, tokens = 10, time = NOW } = {}) {
  return {
    type: 'compaction/summary',
    seq,
    time,
    data: {
      compactionId,
      summary: [{ type: 'text', text: text ?? `${TRUNCATE_SUMMARY_PREFIX}截断了 ${shadowedSeqs.length} 条` }],
      shadowedSeqs,
      shadowedTokenCount: tokens,
    },
  }
}

/**
 * 四轮对话：seq 0/1 已被截断，seq 2/3 仍在上下文。
 * 返回 { events, surfaceSeqs, truncations, deriveMessage }
 */
function fixture() {
  const events = [
    { type: 'user/message', seq: 0, time: NOW - 2 * HOUR, surfaceOp: 'append', data: { text: '我们决定用蓝绿部署' } },
    { type: 'assistant/message', seq: 1, time: NOW - 2 * HOUR + 60_000, surfaceOp: 'append', data: { text: '蓝绿部署需要两套环境' } },
    { type: 'user/message', seq: 2, time: NOW - HOUR, surfaceOp: 'append', data: { text: '上线窗口定在周五' } },
    { type: 'assistant/message', seq: 3, time: NOW - HOUR + 60_000, surfaceOp: 'append', data: { text: '好的，周五上线' } },
    summaryEvent(4, { shadowedSeqs: [0, 1], tokens: 120 }),
  ]
  const surfaceSeqs = new Set([2, 3, 4])
  const deriveMessage = (event) => {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') return null
    return {
      role: event.type === 'user/message' ? 'user' : 'assistant',
      content: [{ type: 'text', text: event.data.text }],
    }
  }
  return {
    events,
    surfaceSeqs,
    truncations: listTruncations(events),
    deriveMessage,
  }
}

const LIMITS = { limit: 20, maxChars: 500 }

// ── formatTime ───────────────────────────────────────────────────────
{
  const text = formatTime(NOW)
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u, `格式应为 YYYY-MM-DD HH:mm，实际 ${text}`)
  assert.equal(formatTime(Number.NaN), '?')
}

// ── listTruncations ──────────────────────────────────────────────────
{
  const found = listTruncations([
    summaryEvent(1, { shadowedSeqs: [10, 11] }),
    { type: 'compaction/summary', seq: 2, data: { compactionId: 'other', summary: [{ type: 'text', text: '普通压缩' }], shadowedSeqs: [1] } },
    summaryEvent(3, { shadowedSeqs: [20] }),
  ])
  assert.equal(found.length, 2, '只认带本插件前缀的摘要')
  assert.deepEqual(found[0].shadowedSeqs, [10, 11])
  assert.equal(found[0].time, NOW, '应保留截断时间')
  assert.deepEqual(listTruncations([]), [])
  assert.deepEqual(listTruncations(undefined), [])
}

// ── compileQuery / matchesQuery ──────────────────────────────────────
{
  assert.equal(compileQuery(''), null)
  assert.equal(compileQuery('   '), null)
  assert.equal(compileQuery(undefined), null)
  assert.equal(compileQuery('|'), null)

  const and = compileQuery('蓝绿 部署')
  assert.ok(matchesQuery('我们决定用蓝绿部署', and), '空格 = 同时包含')
  assert.equal(matchesQuery('只提到蓝绿', and), false)

  const or = compileQuery('蓝绿|周五')
  assert.ok(matchesQuery('我们用蓝绿', or))
  assert.ok(matchesQuery('定在周五', or))
  assert.equal(matchesQuery('无关内容', or), false)

  const mixed = compileQuery('蓝绿 部署|周五')
  assert.ok(matchesQuery('蓝绿部署方案', mixed), '(a 且 b) 或 c')
  assert.ok(matchesQuery('周五上线', mixed))
  assert.equal(matchesQuery('蓝绿但没有排期也没有日期', mixed), false, 'AND 组未全部满足时不算命中')

  const wildcard = compileQuery('conf*')
  assert.ok(matchesQuery('configuration file', wildcard))
  assert.ok(matchesQuery('conf', wildcard), '* 可匹配空串')
  assert.equal(matchesQuery('config', wildcard), true)
  assert.equal(matchesQuery('con', wildcard), false)

  // 大小写不敏感
  assert.ok(matchesQuery('Deployment Plan', compileQuery('deployment')))

  // 正则元字符按字面量处理，不得被当成语法
  const literal = compileQuery('a.b(c)')
  assert.ok(matchesQuery('值 a.b(c) 结束', literal))
  assert.equal(matchesQuery('aXb(c)', literal), false, '点号必须按字面量匹配')
}

// ── parseTimeBound ───────────────────────────────────────────────────
{
  assert.equal(parseTimeBound(undefined, NOW), null)
  assert.equal(parseTimeBound('', NOW), null)
  assert.deepEqual(parseTimeBound('2h', NOW), { value: NOW - 2 * HOUR })
  assert.deepEqual(parseTimeBound('90m', NOW), { value: NOW - 90 * 60_000 })
  assert.deepEqual(parseTimeBound('3d', NOW), { value: NOW - 3 * 24 * HOUR })
  assert.deepEqual(parseTimeBound('30s', NOW), { value: NOW - 30_000 })
  assert.deepEqual(parseTimeBound('250ms', NOW), { value: NOW - 250 })
  assert.deepEqual(parseTimeBound('2026-11-30T20:00:00+08:00', NOW), { value: Date.parse('2026-11-30T20:00:00+08:00') })
  const bad = parseTimeBound('昨天', NOW)
  assert.ok(bad !== null && 'error' in bad, '无法识别的时间必须报错，不能静默忽略')
}

// ── collectCandidates ────────────────────────────────────────────────
{
  const { events, surfaceSeqs, deriveMessage } = fixture()
  const truncated = collectCandidates(events, surfaceSeqs, 'truncated', deriveMessage, 500)
  assert.deepEqual(truncated.map(item => item.seq), [0, 1], '默认只看已移出上下文的消息')
  assert.equal(truncated[0].inContext, false)

  const all = collectCandidates(events, surfaceSeqs, 'all', deriveMessage, 500)
  assert.deepEqual(all.map(item => item.seq), [0, 1, 2, 3])
  assert.deepEqual(all.filter(item => item.inContext).map(item => item.seq), [2, 3])

  // 替换型事件（检查点）不参与检索
  assert.equal(all.some(item => item.seq === 4), false)
}

// ── buildRecallResponse：状态清单 ────────────────────────────────────
{
  const f = fixture()
  const response = buildRecallResponse({ ...f, args: {}, limits: LIMITS, now: NOW })
  assert.equal(response.mode, 'status')
  assert.ok(response.text.includes('共 1 次截断'), '必须报告截断次数')
  assert.ok(response.text.includes(formatTime(NOW)), '必须报告每次截断的时间')
  assert.ok(response.text.includes('120 tokens'))
  assert.ok(response.text.includes('历史消息共 4 条'), '必须报告历史规模')
  assert.ok(response.text.includes('2 条已移出上下文'), '必须区分在上下文内外')
  assert.ok(response.text.includes('2 条仍在上下文中'))
}

// ── buildRecallResponse：关键词检索 ──────────────────────────────────
{
  const f = fixture()
  const hit = buildRecallResponse({ ...f, args: { query: '蓝绿' }, limits: LIMITS, now: NOW })
  assert.equal(hit.mode, 'search')
  assert.equal(hit.matched, 2, '两条被截断的消息都提到蓝绿')
  assert.ok(hit.text.includes('[#0]'), '结果必须带稳定的 #seq')
  assert.ok(hit.text.includes('我们决定用蓝绿部署'))

  // scope=all 能查到仍在上下文里的内容
  const all = buildRecallResponse({ ...f, args: { query: '周五', scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(all.matched, 2)
  assert.ok(all.text.includes('仍在上下文'))
}

// ── buildRecallResponse：无匹配必须明说 ──────────────────────────────
{
  const f = fixture()
  const miss = buildRecallResponse({ ...f, args: { query: '完全不存在' }, limits: LIMITS, now: NOW })
  assert.equal(miss.mode, 'search')
  assert.equal(miss.matched, 0)
  assert.equal(miss.shown, 0)
  assert.ok(miss.text.includes('未匹配到任何内容'), '必须明确报无匹配，不能静默回退')
}

// ── buildRecallResponse：时间筛选 ────────────────────────────────────
{
  const f = fixture()
  // 最近 90 分钟内没有任何被截断内容（被截断的两条在 2 小时前）
  const recent = buildRecallResponse({ ...f, args: { from: '90m', scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(recent.matched, 2, '只剩最近一小时的 user/assistant 两条')
  assert.ok(recent.text.includes('上线窗口定在周五'))
  assert.equal(recent.text.includes('我们决定用蓝绿部署'), false)

  // 时间范围能排除
  const old = buildRecallResponse({ ...f, args: { to: '90m', scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(old.matched, 2)
  assert.ok(old.text.includes('我们决定用蓝绿部署'))
}

// ── buildRecallResponse：cursor 展开 ─────────────────────────────────
{
  const f = fixture()
  const expanded = buildRecallResponse({
    ...f, args: { cursor: '1', before: 1, after: 1, scope: 'all' }, limits: LIMITS, now: NOW,
  })
  assert.equal(expanded.mode, 'expand')
  assert.equal(expanded.shown, 3, '前后各一条，共三条')
  assert.ok(expanded.text.includes('← 定位点'), '必须标出定位点')
  assert.ok(expanded.text.includes('[#1]'))
  assert.ok(expanded.text.includes('[#0]'))
  assert.ok(expanded.text.includes('[#2]'))

  // 允许带 # 前缀
  const hashed = buildRecallResponse({
    ...f, args: { cursor: '#0', before: 0, after: 1, scope: 'all' }, limits: LIMITS, now: NOW,
  })
  assert.equal(hashed.shown, 2)

  // 越界/非法 cursor 必须报错，不能静默回退到最近一次
  const invalid = buildRecallResponse({ ...f, args: { cursor: 'abc' }, limits: LIMITS, now: NOW })
  assert.equal(invalid.mode, 'error')
  assert.ok(invalid.text.includes('不是有效的消息编号'))

  // 仍在上下文的 seq 在 truncated 范围里找不到 → 明确提示
  const wrongScope = buildRecallResponse({ ...f, args: { cursor: '2' }, limits: LIMITS, now: NOW })
  assert.equal(wrongScope.mode, 'error')
  assert.ok(wrongScope.text.includes('未找到 #2'))
  assert.ok(wrongScope.text.includes('scope: "all"'), '应提示改用 all')
}

// ── buildRecallResponse：时间参数非法 ────────────────────────────────
{
  const f = fixture()
  const bad = buildRecallResponse({ ...f, args: { from: '昨天' }, limits: LIMITS, now: NOW })
  assert.equal(bad.mode, 'error')
  assert.ok(bad.text.includes('无法识别的时间'))
}

// ── buildRecallResponse：分页 ────────────────────────────────────────
{
  const f = fixture()
  const page1 = buildRecallResponse({ ...f, args: { scope: 'all', limit: 2 }, limits: LIMITS, now: NOW })
  // scope=all + 无关键词 = 无筛选 → 状态模式
  assert.equal(page1.mode, 'status')

  const filtered = buildRecallResponse({
    ...f, args: { query: '部署|周五', scope: 'all', limit: 2 }, limits: LIMITS, now: NOW,
  })
  assert.equal(filtered.matched, 4)
  assert.equal(filtered.shown, 2)
  assert.equal(filtered.nextOffset, 2)
  assert.ok(filtered.text.includes('offset=2'))

  const page2 = buildRecallResponse({
    ...f, args: { query: '部署|周五', scope: 'all', limit: 2, offset: 2 }, limits: LIMITS, now: NOW,
  })
  assert.equal(page2.shown, 2)
  assert.equal(page2.nextOffset, null)

  const beyond = buildRecallResponse({
    ...f, args: { query: '部署|周五', scope: 'all', offset: 99 }, limits: LIMITS, now: NOW,
  })
  assert.equal(beyond.shown, 0)
  assert.ok(beyond.text.includes('已超出范围'), '越界 offset 必须明说')
}

// ── renderContent / boundText ────────────────────────────────────────
{
  assert.equal(renderContent([{ type: 'text', text: 'hello' }]), 'hello')
  const mixed = renderContent([
    { type: 'text', text: 'hi' },
    { type: 'tool-call', name: 'read', argsRaw: '{}' },
    { type: 'image' },
  ])
  assert.ok(mixed.includes('[调用 read {}]'))
  assert.ok(mixed.includes('[图片]'))
  assert.equal(boundText('abc', 10), 'abc')
  assert.ok(boundText('a'.repeat(50), 10).includes('原长 50 字符'))
}

// ── renderContent 必须尊重 maxChars ──────────────────────────────────
// 回归用例：曾漏掉 boundText，导致单条消息原样返回、长系统提示词把输出撑到数万字符。
{
  const long = 'x'.repeat(5000)
  const bounded = renderContent([{ type: 'text', text: long }], 100)
  assert.ok(bounded.length < 200, `单条渲染必须被压到上限附近，实际 ${bounded.length}`)
  assert.ok(bounded.includes('原长 5000 字符'))
  // 上限经由 collectCandidates 传导到检索结果
  const events = [{
    type: 'user/message', seq: 0, time: NOW, surfaceOp: 'append', data: {},
  }]
  const candidates = collectCandidates(
    events, new Set(), 'all', () => ({ role: 'user', content: [{ type: 'text', text: long }] }), 100,
  )
  assert.ok(candidates[0].text.length < 200, 'collectCandidates 必须把单条文本压到 maxChars')
}

// ── 参数校验：一律显式报错，不得静默兜底 ─────────────────────────────
{
  const f = fixture()
  const run = args => buildRecallResponse({ ...f, args, limits: LIMITS, now: NOW })

  // 非法 scope 不能悄悄按 truncated 处理
  const badScope = run({ query: '蓝绿', scope: 'banana' })
  assert.equal(badScope.mode, 'error')
  assert.ok(badScope.text.includes('scope 只能是'), `实际：${badScope.text}`)

  // limit 0 / 负数必须报错，不能当默认值
  for (const limit of [0, -1]) {
    const bad = run({ query: '蓝绿', limit })
    assert.equal(bad.mode, 'error', `limit=${limit} 应报错`)
    assert.ok(bad.text.includes('limit 必须是'), `实际：${bad.text}`)
  }

  // before / after 负数必须报错
  const badBefore = run({ cursor: '0', before: -1 })
  assert.equal(badBefore.mode, 'error')
  assert.ok(badBefore.text.includes('before 必须是非负整数'))
  const badAfter = run({ cursor: '0', after: -2 })
  assert.equal(badAfter.mode, 'error')
  assert.ok(badAfter.text.includes('after 必须是非负整数'))

  // cursor 与 query/from/to 互斥，必须提示而不是丢掉 query
  const conflict = run({ cursor: '0', query: '蓝绿', scope: 'all' })
  assert.equal(conflict.mode, 'error')
  assert.ok(conflict.text.includes('不能同时使用'), `实际：${conflict.text}`)

  // 旧参数 nth 已被移除，必须明确告知
  const stale = run({ nth: 5 })
  assert.equal(stale.mode, 'error')
  assert.ok(stale.text.includes('不认识的参数'), `实际：${stale.text}`)
  assert.ok(stale.text.includes('nth'))
}

// ── cursor 未找到：提示必须按 scope 分支 ─────────────────────────────
// 回归用例：曾在 scope=all 时仍提示「试 scope: "all"」，自相矛盾。
{
  const f = fixture()
  const inAll = buildRecallResponse({ ...f, args: { cursor: '999', scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(inAll.mode, 'error')
  assert.equal(
    inAll.text.includes('试 scope: "all"'),
    false,
    '已在 all 范围时不得再建议改用 all',
  )
  assert.ok(inAll.text.includes('不是一条对话消息'))

  const inTruncated = buildRecallResponse({ ...f, args: { cursor: '999', scope: 'truncated' }, limits: LIMITS, now: NOW })
  assert.ok(
    inTruncated.text.includes('试 scope: "all"'),
    'truncated 范围下应提示改用 all',
  )
}

// ── before/after 上限被夹时必须如实告知 ──────────────────────────────
{
  const f = fixture()
  const clamped = buildRecallResponse({
    ...f, args: { cursor: '1', after: 9999, scope: 'all' }, limits: LIMITS, now: NOW,
  })
  assert.equal(clamped.mode, 'expand')
  assert.ok(clamped.text.includes('after 已按上限'), `实际尾部：${clamped.text.slice(-80)}`)

  // 未超限时不应出现该提示
  const normal = buildRecallResponse({
    ...f, args: { cursor: '1', after: 1, scope: 'all' }, limits: LIMITS, now: NOW,
  })
  assert.equal(normal.text.includes('已按上限'), false)
}

// ── 纯日期必须按本地时间解析 ─────────────────────────────────────────
// 回归用例：`Date.parse('2026-11-30')` 把它当 UTC 零点，与
// `Date.parse('2026-11-30T00:00:00')`（本地）不一致，东八区会差 8 小时。
{
  const localMidnight = new Date(2026, 10, 30, 0, 0, 0, 0).getTime()
  assert.deepEqual(parseTimeBound('2026-11-30', NOW), { value: localMidnight }, 'from 取本地 00:00')
  assert.deepEqual(
    parseTimeBound('2026-11-30', NOW, { endOfDay: true }),
    { value: localMidnight + 86_400_000 - 1 },
    'to 取当天最后一毫秒',
  )
  // 带时间的本地写法必须与纯日期对齐
  assert.deepEqual(parseTimeBound('2026-11-30T00:00:00', NOW), { value: localMidnight })

  // 不存在的日期不得被 Date 悄悄进位
  const bad = parseTimeBound('2026-02-31', NOW)
  assert.ok(bad !== null && 'error' in bad, '2 月 31 日必须报错')
}

// ── from/to 传同一天不能退化成零宽窗口 ───────────────────────────────
{
  // 用本地时间构造，避免把东八区偏移写进断言。
  const day = new Date(2026, 10, 30, 9, 0, 0, 0).getTime()
  const events = [
    { type: 'user/message', seq: 0, time: day, surfaceOp: 'append', data: {} },
  ]
  const r = buildRecallResponse({
    events,
    surfaceSeqs: new Set(),
    truncations: [],
    deriveMessage: () => ({ role: 'user', content: [{ type: 'text', text: 'token' }] }),
    args: { from: '2026-11-30', to: '2026-11-30' },
    now: day,
  })
  assert.equal(r.matched, 1, `同一天应覆盖当天全部消息，实际 matched=${r.matched}`)
}

// ── 传了 query 但为空：必须报错而不是退回帮助文本 ────────────────────
{
  const f = fixture()
  for (const query of ['', '|', '   ']) {
    const r = buildRecallResponse({ ...f, args: { query }, limits: LIMITS, now: NOW })
    assert.equal(r.mode, 'error', `query=${JSON.stringify(query)} 应报错`)
    assert.ok(r.text.includes('query 是空的'), `实际：${r.text}`)
  }
  // `*` 仍然表示匹配全部
  const all = buildRecallResponse({ ...f, args: { query: '*', scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(all.mode, 'search')
  assert.equal(all.matched, 4)
}

// ── 续行缩进：顶层结果行必须唯一可辨 ─────────────────────────────────
// 回归用例：召回的历史输出本身含 [#N] 行，若续行不缩进就会与结果行同形。
{
  const r = buildRecallResponse({
    events: [{ type: 'user/message', seq: 9, time: NOW, surfaceOp: 'append', data: {} }],
    surfaceSeqs: new Set(),
    truncations: [],
    deriveMessage: () => ({
      role: 'user',
      content: [
        { type: 'text', text: '历史输出里有 [#42] 这样的行' },
        { type: 'text', text: '[#43] 和我长得很像' },
      ],
    }),
    args: { query: '*', scope: 'all' },
    now: NOW,
  })
  const topLevel = r.text.split('\n').filter(line => /^\[#/u.test(line))
  assert.equal(topLevel.length, 1, '顶格以 [# 开头的行应当只有真正的结果行')
  assert.ok(r.text.includes('\n    [#43]'), '续行必须被缩进')
}

// ── 时间界显示：秒非 0 时不得丢精度 ──────────────────────────────────
{
  // formatTimeBound 按本地时区渲染，所以输入也必须按本地时区构造。
  assert.equal(formatTimeBound(new Date(2026, 10, 30, 21, 13, 0, 0).getTime()), '2026-11-30 21:13')
  assert.equal(formatTimeBound(new Date(2026, 10, 30, 21, 13, 30, 0).getTime()), '2026-11-30 21:13:30')

  const f = fixture()
  const r = buildRecallResponse({ ...f, args: { from: '2026-11-30 21:13:30' }, limits: LIMITS, now: NOW })
  const line = r.text.split('\n').find(item => item.includes('不早于'))
  assert.ok(line !== undefined && line.includes('21:13:30'), `过滤条件应保留秒，实际：${line}`)
}

// ── 月 / 年粒度同样按本地时间 ────────────────────────────────────────
// 回归用例：只有 YYYY-MM-DD 做了本地化，YYYY-MM 与 YYYY 仍走 Date.parse 的 UTC 零点。
{
  const monthStart = new Date(2026, 10, 1, 0, 0, 0, 0).getTime()
  const monthEnd = new Date(2026, 11, 1, 0, 0, 0, 0).getTime() - 1
  assert.deepEqual(parseTimeBound('2026-11', NOW), { value: monthStart })
  assert.deepEqual(parseTimeBound('2026-11', NOW, { endOfDay: true }), { value: monthEnd })

  const yearStart = new Date(2026, 0, 1, 0, 0, 0, 0).getTime()
  const yearEnd = new Date(2027, 0, 1, 0, 0, 0, 0).getTime() - 1
  assert.deepEqual(parseTimeBound('2026', NOW), { value: yearStart })
  assert.deepEqual(parseTimeBound('2026', NOW, { endOfDay: true }), { value: yearEnd })

  // 非法粒度必须报错
  for (const bad of ['2026-13', '2026-00', '0999']) {
    const result = parseTimeBound(bad, NOW)
    assert.ok(result !== null && 'error' in result, `${bad} 应报错，实际 ${JSON.stringify(result)}`)
  }
}

// ── 整月窗口能覆盖该月全部消息 ───────────────────────────────────────
{
  // 边界一律用本地时间构造：窗口语义本身是「本地月份的起止」，
  // 若写死 +08:00，在 UTC runner 上四条消息的归属会整体移位。
  const events = [
    { type: 'user/message', seq: 0, time: new Date(2026, 10, 1, 0, 0, 0, 0).getTime(), surfaceOp: 'append', data: {} },
    { type: 'user/message', seq: 1, time: new Date(2026, 10, 30, 23, 59, 0, 0).getTime(), surfaceOp: 'append', data: {} },
    { type: 'user/message', seq: 2, time: new Date(2026, 9, 31, 23, 59, 0, 0).getTime(), surfaceOp: 'append', data: {} },
    { type: 'user/message', seq: 3, time: new Date(2026, 11, 1, 0, 0, 0, 0).getTime(), surfaceOp: 'append', data: {} },
  ]
  const r = buildRecallResponse({
    events,
    surfaceSeqs: new Set(),
    truncations: [],
    deriveMessage: () => ({ role: 'user', content: [{ type: 'text', text: 'token' }] }),
    args: { from: '2026-11', to: '2026-11' },
    now: NOW,
  })
  assert.equal(r.matched, 2, `整月窗口应恰好覆盖 11 月的两条，实际 ${r.matched}`)
}

// ── cursor 模式不接受 limit / offset ─────────────────────────────────
// 回归用例：两者在展开模式下被静默忽略，让人误以为生效。
{
  const f = fixture()
  for (const extra of [{ limit: 1 }, { offset: 1 }]) {
    const r = buildRecallResponse({ ...f, args: { cursor: '1', before: 1, after: 1, ...extra }, limits: LIMITS, now: NOW })
    assert.equal(r.mode, 'error', `${JSON.stringify(extra)} 应与 cursor 冲突`)
    assert.ok(r.text.includes('limit/offset 不适用'), `实际：${r.text}`)
  }
  // 不带 limit/offset 的展开仍然正常
  const ok = buildRecallResponse({ ...f, args: { cursor: '1', before: 1, after: 1, scope: 'all' }, limits: LIMITS, now: NOW })
  assert.equal(ok.mode, 'expand')
}

console.log('recall.test.mjs: OK')
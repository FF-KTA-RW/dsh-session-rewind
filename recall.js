/**
 * 会话截断 — 被截断内容的检索与查回（纯函数，无外部依赖）。
 *
 * 截断后原文仍在 append-only 日志里。本模块提供：
 * - `listTruncations`：历次截断清单（时间、条数、token）；
 * - `compileQuery` / `parseTimeBound`：关键词与时间筛选；
 * - `buildRecallResponse`：把上述能力组装成一段给模型读的文本。
 *
 * 所有函数都可注入 `now` 与 `deriveMessage`，因此可完全离线测试。
 */

import { isTruncateSummary } from './marker.js'

/** 单条消息正文的默认长度上限。 */
export const DEFAULT_MESSAGE_CHARS = 1200

/** 单次返回的默认条数。 */
export const DEFAULT_LIMIT = 20

/** 单次返回的条数上限。 */
export const MAX_LIMIT = 100

/** `cursor` 展开时默认往前取几条。 */
export const DEFAULT_BEFORE = 8

/** `cursor` 展开时默认往后取几条。 */
export const DEFAULT_AFTER = 8

/** 状态清单里最多逐条列出的截断次数，超出则只给汇总。 */
export const MAX_LISTED_TRUNCATIONS = 20

/** 参与检索的事件类型：只有这些会产生对话消息。 */
const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])

/**
 * 把毫秒时间格式化为本地 `YYYY-MM-DD HH:mm`。
 * @param {unknown} ms 毫秒时间戳
 * @returns {string} 格式化结果，非法输入返回 `?`
 */
export function formatTime(ms) {
  if (!Number.isFinite(ms)) return '?'
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 格式化时间界，秒不为 0 时补上秒，避免「21:13:30 显示成 21:13」丢失精度。
 * @param {number} ms 毫秒时间戳
 * @returns {string} 格式化结果
 */
export function formatTimeBound(ms) {
  const base = formatTime(ms)
  if (ms % 60_000 === 0) return base
  return `${base}:${String(new Date(ms).getSeconds()).padStart(2, '0')}`
}

/**
 * 从会话事件里按日志顺序列出本插件做过的全部截断。
 * @param {readonly { type?: string, seq?: number, time?: number, data?: any }[]} events 完整会话事件
 * @returns {{ summarySeq: number, compactionId: string, time: number, shadowedSeqs: number[], shadowedTokenCount: number, text: string }[]}
 */
export function listTruncations(events) {
  const found = []
  if (!Array.isArray(events)) return found
  for (const event of events) {
    if (event === undefined || event.type !== 'compaction/summary') continue
    const data = event.data
    if (data === undefined || typeof data.compactionId !== 'string') continue
    const summary = Array.isArray(data.summary) ? data.summary : []
    const text = summary.map(block => (block?.type === 'text' ? block.text : '')).join('')
    if (!isTruncateSummary(text)) continue
    const shadowedSeqs = Array.isArray(data.shadowedSeqs)
      ? data.shadowedSeqs.filter(seq => Number.isSafeInteger(seq) && seq >= 0)
      : []
    found.push({
      summarySeq: event.seq,
      compactionId: data.compactionId,
      time: Number.isFinite(event.time) ? event.time : Number.NaN,
      shadowedSeqs,
      shadowedTokenCount: Number.isSafeInteger(data.shadowedTokenCount) ? data.shadowedTokenCount : 0,
      text,
    })
  }
  return found
}

/**
 * 把内容块渲染成纯文本。
 * @param {unknown} content 内容块数组
 * @param {number} maxChars 单条上限
 * @returns {string} 渲染结果，长度不超过 maxChars
 */
export function renderContent(content, maxChars = DEFAULT_MESSAGE_CHARS) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'tool-call') {
      parts.push(`[调用 ${String(block.name)} ${typeof block.argsRaw === 'string' ? block.argsRaw : ''}]`)
    } else if (block.type === 'image') {
      parts.push('[图片]')
    } else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(`[思考] ${block.text}`)
    } else {
      parts.push(`[${String(block.type)}]`)
    }
  }
  const bound = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MESSAGE_CHARS
  return boundText(parts.join('\n').trim(), bound)
}

/**
 * 截断过长文本并标注。
 * @param {string} text 原文
 * @param {number} maxChars 上限
 * @returns {string} 有界文本
 */
export function boundText(text, maxChars) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}…（已截断，原长 ${text.length} 字符）`
}

/**
 * 把单个关键词编译成正则；`*` 是通配符，其余字符按字面量匹配。
 * @param {string} term 单个关键词
 * @returns {RegExp} 大小写不敏感的正则
 */
function termToRegExp(term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const withWildcard = escaped.replace(/\\\*/gu, '.*')
  return new RegExp(withWildcard, 'iu')
}

/**
 * 编译关键词表达式。
 *
 * 语法：
 * - `a b`  → 同时包含 a 与 b（AND）
 * - `a|b`  → 包含 a 或 b（OR）
 * - `a b|c`  → (a 且 b) 或 c
 * - `*` 匹配任意长度字符
 *
 * 对应 SQL 直觉即 `like '%a%'`、`like '%a%b%'`、`like '%a%' or like '%b%'`。
 * @param {unknown} query 关键词表达式
 * @returns {{ source: string, groups: RegExp[][] } | null} 空表达式返回 null
 */
export function compileQuery(query) {
  if (typeof query !== 'string') return null
  const source = query.trim()
  if (source === '') return null
  const groups = []
  for (const rawGroup of source.split('|')) {
    const terms = rawGroup.trim().split(/\s+/u).filter(term => term !== '')
    if (terms.length === 0) continue
    groups.push(terms.map(termToRegExp))
  }
  if (groups.length === 0) return null
  return { source, groups }
}

/**
 * 判断一段文本是否满足关键词表达式。
 * @param {string} text 待匹配文本
 * @param {{ groups: RegExp[][] }} compiled 已编译表达式
 * @returns {boolean} 命中时为 true
 */
export function matchesQuery(text, compiled) {
  return compiled.groups.some(group => group.every(pattern => pattern.test(text)))
}

/**
 * 按「日 / 月 / 年」三种粒度解析出本地时间区间。
 *
 * 这几种裸写法都不能交给 `Date.parse`：规范把它当作 **UTC**，
 * 与带时间的裸字符串（按本地时间解析）不一致，东八区会差 8 小时。
 * @param {string} raw 已 trim 的时间文本
 * @param {boolean} endOfPeriod 为真时返回该周期的最后一毫秒
 * @returns {{ value: number } | { error: string } | null} 不匹配任何粒度时返回 null
 */
function parseLocalPeriod(raw, endOfPeriod) {
  const dayOnly = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(raw)
  if (dayOnly !== null) {
    const year = Number(dayOnly[1])
    const month = Number(dayOnly[2])
    const day = Number(dayOnly[3])
    const start = new Date(year, month - 1, day, 0, 0, 0, 0)
    // 拒绝 2026-02-31 这类会被 Date 悄悄进位的日期。
    if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
      return { error: `「${raw}」不是一个存在的日期。` }
    }
    const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime() - 1
    return { value: endOfPeriod ? end : start.getTime() }
  }

  const monthOnly = /^(\d{4})-(\d{1,2})$/u.exec(raw)
  if (monthOnly !== null) {
    const year = Number(monthOnly[1])
    const month = Number(monthOnly[2])
    if (month < 1 || month > 12) return { error: `「${raw}」的月份不合法（应在 01–12）。` }
    const start = new Date(year, month - 1, 1, 0, 0, 0, 0)
    const end = new Date(year, month, 1, 0, 0, 0, 0).getTime() - 1
    return { value: endOfPeriod ? end : start.getTime() }
  }

  const yearOnly = /^(\d{4})$/u.exec(raw)
  if (yearOnly !== null) {
    const year = Number(yearOnly[1])
    if (year < 1000) return { error: `「${raw}」的年份不合法。` }
    const start = new Date(year, 0, 1, 0, 0, 0, 0)
    const end = new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime() - 1
    return { value: endOfPeriod ? end : start.getTime() }
  }

  return null
}

/**
 * 解析时间界。
 *
 * 支持四种写法：
 * - 纯日期 `2026-11-30` / `2026-11` / `2026`：**按本地时间**算。`from` 取周期起点，
 *   `to` 取周期最后一点，这样 from/to 传同一个周期不会退化成零宽窗口。
 * - 绝对时间：`2026-11-30 20:00`、ISO 串，交给 `Date.parse`（无时区后缀按本地时间）
 * - 相对时长：`30m`、`2h`、`3d`，表示「从 now 往前推这么久」
 * @param {unknown} text 时间文本
 * @param {number} now 当前时间戳（毫秒）
 * @param {{ endOfDay?: boolean }} [options] `endOfDay` 为真时取周期最后一点
 * @returns {{ value: number } | { error: string } | null} 空输入返回 null
 */
export function parseTimeBound(text, now, options = {}) {
  if (text === undefined || text === null) return null
  const raw = String(text).trim()
  if (raw === '') return null

  const period = parseLocalPeriod(raw, options.endOfDay === true)
  if (period !== null) return period

  const relative = /^(\d+)\s*(ms|s|m|h|d)$/iu.exec(raw)
  if (relative !== null) {
    const amount = Number(relative[1])
    const unit = relative[2].toLowerCase()
    const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit]
    return { value: now - amount * scale }
  }

  const parsed = Date.parse(raw)
  if (Number.isFinite(parsed)) return { value: parsed }
  return { error: `无法识别的时间「${raw}」；请用 2026-11-30 20:00 这样的时间，或 30m / 2h / 3d 这样的相对时长。` }
}

/**
 * 从事件序列里挑出参与检索的对话消息。
 *
 * 只取「追加来源」的 surface 事件：替换型事件（压缩/截断检查点）是系统合成的摘要，
 * 不是原始对话；原始内容以追加事件的形态一直留在日志里。
 * @param {readonly any[]} events 完整事件（下标即 seq）
 * @param {ReadonlySet<number>} surfaceSeqs 当前 surface 节点 seq 集合
 * @param {'truncated'|'all'} scope 检索范围
 * @returns {{ seq: number, time: number, role: string, text: string, inContext: boolean }[]}
 */
export function collectCandidates(events, surfaceSeqs, scope, deriveMessage, maxChars) {
  const result = []
  const limitChars = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MESSAGE_CHARS
  for (const event of events) {
    if (event === undefined || event === null) continue
    if (!SURFACE_TYPES.has(event.type)) continue
    if (event.surfaceOp !== 'append') continue
    const inContext = surfaceSeqs.has(event.seq)
    if (scope === 'truncated' && inContext) continue
    let message = null
    try {
      message = deriveMessage(event)
    } catch {
      message = null
    }
    if (message === null || message === undefined) continue
    const text = renderContent(message.content, limitChars)
    if (text === '') continue
    result.push({
      seq: event.seq,
      time: Number.isFinite(event.time) ? event.time : Number.NaN,
      role: typeof message.role === 'string' ? message.role : String(event.type),
      text,
      inContext,
    })
  }
  return result
}

/**
 * 状态清单：截断次数、每次时间与规模、历史消息规模。
 * @param {{ truncations: any[], messages: any[], scope: string }} input 汇总输入
 * @returns {string} 状态文本
 */
export function renderStatus(input) {
  const { truncations, messages, scope } = input
  const inContextCount = messages.filter(item => item.inContext).length
  const truncatedCount = messages.length - inContextCount
  const lines = []

  if (truncations.length === 0) {
    lines.push('本会话没有发生过截断。')
  } else {
    lines.push(`本会话共 ${truncations.length} 次截断：`)
    const listed = truncations.slice(-MAX_LISTED_TRUNCATIONS)
    if (truncations.length > listed.length) {
      lines.push(`（只列出最近 ${listed.length} 次，更早的 ${truncations.length - listed.length} 次已省略）`)
    }
    for (const [index, item] of listed.entries()) {
      const ordinal = truncations.length - listed.length + index + 1
      lines.push(`- 第 ${ordinal} 次 ${formatTime(item.time)}：${item.shadowedSeqs.length} 条，约 ${item.shadowedTokenCount} tokens`)
    }
  }
  lines.push(`历史消息共 ${messages.length} 条：${truncatedCount} 条已移出上下文，${inContextCount} 条仍在上下文中。`)
  if (scope === 'truncated') {
    lines.push('当前检索范围 scope=truncated（只查已移出上下文的内容）；要连上下文里的内容一起查，传 scope: "all"。')
  }
  return lines.join('\n')
}

/**
 * 渲染一条命中消息。
 *
 * 消息正文里的换行会被缩进，保证「顶层结果行」始终以 `[#` 顶格开头。
 * 否则召回的历史输出（本身含 `[#N]` 行）会与结果行同形，机械解析时分不清。
 * @param {{ seq: number, time: number, role: string, text: string, inContext: boolean }} item 消息
 * @param {boolean} isAnchor 是否为定位点
 * @returns {string} 单行文本（正文内可能含缩进的续行）
 */
function renderLine(item, isAnchor) {
  const marker = isAnchor ? ' ← 定位点' : ''
  const where = item.inContext ? '（仍在上下文）' : ''
  const body = item.text.replace(/\n/gu, '\n    ')
  return `[#${item.seq}] ${formatTime(item.time)} ${item.role}${where}: ${body}${marker}`
}

/** 工具接受的参数名；其余一律视为调用方写错。 */
const KNOWN_ARGS = Object.freeze(['query', 'from', 'to', 'scope', 'cursor', 'before', 'after', 'offset', 'limit'])

/**
 * 校验入参形状。
 *
 * 这里刻意选择「显式报错」而不是静默用默认值：模型看到静默兜底会以为参数生效了，
 * 于是反复用同样的错误写法重试。未知参数尤其重要——裸 ToolDefinition 不经过
 * schema 校验，形如旧版 `nth` 的参数必须由这里拦下。
 * @param {Record<string, unknown>} args 工具入参
 * @returns {{ error: string } | null} 校验失败时返回错误说明
 */
export function validateArgs(args) {
  const unknown = Object.keys(args).filter(key => !KNOWN_ARGS.includes(key))
  if (unknown.length > 0) {
    return {
      error: `不认识的参数：${unknown.map(key => `「${key}」`).join('、')}。`
        + `可用参数：${KNOWN_ARGS.join('、')}。`,
    }
  }

  if (args.scope !== undefined && args.scope !== 'truncated' && args.scope !== 'all') {
    return {
      error: `scope 只能是 "truncated" 或 "all"，收到「${String(args.scope)}」。`,
    }
  }

  const hasCursor = args.cursor !== undefined && args.cursor !== null && args.cursor !== ''
  if (args.query !== undefined && typeof args.query !== 'string') {
    return { error: `query 必须是字符串，收到「${String(args.query)}」。` }
  }
  const queryText = typeof args.query === 'string' ? args.query.trim() : ''
  // 传了 query 却什么都匹配不了（空串、只有空格或 `|`）：明确报错，
  // 不要退回帮助文本让人以为参数生效了。
  if (args.query !== undefined && compileQuery(args.query) === null) {
    return {
      error: 'query 是空的（或只含分隔符 `|`）。要匹配全部内容请用 `*`；要只看状态请不传 query。',
    }
  }
  const hasFilter = queryText !== '' || args.from !== undefined || args.to !== undefined
  if (hasCursor && hasFilter) {
    return {
      error: 'cursor 与 query/from/to 不能同时使用：cursor 用来展开某条消息前后的对话，'
        + 'query/from/to 用来检索。请拆成两次调用。',
    }
  }
  if (hasCursor && (args.limit !== undefined || args.offset !== undefined)) {
    return {
      error: 'cursor 模式下范围由 before/after 决定，limit/offset 不适用；'
        + '要分页请改用 query 检索。',
    }
  }

  for (const key of ['before', 'after', 'offset', 'limit']) {
    const value = args[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 0) {
      const lower = key === 'limit' ? '大于 0 的整数' : '非负整数'
      return { error: `${key} 必须是${lower}，收到「${String(value)}」。` }
    }
    if (key === 'limit' && value === 0) {
      return { error: 'limit 必须是大于 0 的整数；要只看状态清单请不传 query。' }
    }
  }

  return null
}

/**
 * 组装一次查回的完整响应文本。
 *
 * 三种形态由入参决定：
 * - 无 `query`、无 `cursor`、无时间界 → 状态清单
 * - 有 `cursor` → 以该消息为中心的前后若干条
 * - 其余 → 关键词/时间检索并分页
 * @param {{
 *   events: readonly any[],
 *   surfaceSeqs: Iterable<number>,
 *   truncations: any[],
 *   deriveMessage: (event: any) => ({ role?: string, content?: unknown } | null),
 *   args?: Record<string, unknown>,
 *   limits?: { limit?: number, maxChars?: number, before?: number, after?: number },
 *   now?: number,
 * }} input 全部输入
 * @returns {{ text: string, mode: 'status'|'search'|'expand'|'error', matched: number, shown: number, nextOffset: number | null }}
 */
export function buildRecallResponse(input) {
  const args = input.args !== null && typeof input.args === 'object' ? input.args : {}

  const invalid = validateArgs(args)
  if (invalid !== null) {
    return { text: invalid.error, mode: 'error', matched: 0, shown: 0, nextOffset: null }
  }

  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const limits = input.limits ?? {}
  const maxChars = Number.isSafeInteger(limits.maxChars) && limits.maxChars > 0
    ? limits.maxChars
    : DEFAULT_MESSAGE_CHARS
  const limitRequested = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : (limits.limit ?? DEFAULT_LIMIT)
  const limit = Math.min(limitRequested, MAX_LIMIT)
  const beforeRequested = Number.isSafeInteger(args.before) && args.before >= 0 ? args.before : (limits.before ?? DEFAULT_BEFORE)
  const afterRequested = Number.isSafeInteger(args.after) && args.after >= 0 ? args.after : (limits.after ?? DEFAULT_AFTER)
  const before = Math.min(beforeRequested, MAX_LIMIT)
  const after = Math.min(afterRequested, MAX_LIMIT)
  const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0
  const scope = args.scope === 'all' ? 'all' : 'truncated'

  /** 被夹到上限时如实告知，而不是悄悄少给。 */
  const clampNotes = []
  if (limitRequested > MAX_LIMIT) clampNotes.push(`limit 已按上限 ${MAX_LIMIT} 处理（请求 ${limitRequested}）`)
  if (beforeRequested > MAX_LIMIT) clampNotes.push(`before 已按上限 ${MAX_LIMIT} 处理（请求 ${beforeRequested}）`)
  if (afterRequested > MAX_LIMIT) clampNotes.push(`after 已按上限 ${MAX_LIMIT} 处理（请求 ${afterRequested}）`)
  const clampNote = clampNotes.length === 0 ? '' : `\n\n（${clampNotes.join('；')}。）`

  const surfaceSeqs = input.surfaceSeqs instanceof Set
    ? input.surfaceSeqs
    : new Set(input.surfaceSeqs ?? [])

  // 状态行始终按「全部历史」统计，否则 scope=truncated 时会把总数说少。
  const allMessages = collectCandidates(input.events, surfaceSeqs, 'all', input.deriveMessage, maxChars)
  const messages = scope === 'all' ? allMessages : allMessages.filter(item => !item.inContext)
  const status = renderStatus({ truncations: input.truncations, messages: allMessages, scope })

  // ── cursor 展开 ────────────────────────────────────────────────────
  if (args.cursor !== undefined && args.cursor !== null && args.cursor !== '') {
    const raw = String(args.cursor).replace(/^#/u, '').trim()
    const cursorSeq = Number(raw)
    if (!Number.isSafeInteger(cursorSeq) || cursorSeq < 0) {
      return {
        text: `${status}\n\ncursor「${String(args.cursor)}」不是有效的消息编号；请传结果行里的 #数字。`,
        mode: 'error',
        matched: 0,
        shown: 0,
        nextOffset: null,
      }
    }
    const index = messages.findIndex(item => item.seq === cursorSeq)
    if (index === -1) {
      // 按当前 scope 分支：已经在 all 里就不该再让人「试 all」。
      const hint = scope === 'all'
        ? '它可能不是一条对话消息（例如系统提示词之外的请求头、工具调用等），或编号本身不存在。'
        : '它可能仍在上下文中（试 scope: "all"），或不是一条对话消息。'
      return {
        text: `${status}\n\n未找到 #${cursorSeq}（scope=${scope}）。${hint}`,
        mode: 'error',
        matched: 0,
        shown: 0,
        nextOffset: null,
      }
    }
    const startIndex = Math.max(0, index - before)
    const endIndex = Math.min(messages.length, index + after + 1)
    const slice = messages.slice(startIndex, endIndex)
    const lines = [
      status,
      '',
      `以 #${cursorSeq} 为中心，前 ${index - startIndex} 条、后 ${endIndex - index - 1} 条：`,
    ]
    for (const item of slice) lines.push(renderLine(item, item.seq === cursorSeq))
    return {
      text: lines.join('\n') + clampNote,
      mode: 'expand',
      matched: slice.length,
      shown: slice.length,
      nextOffset: null,
    }
  }

  // ── 关键词与时间筛选 ────────────────────────────────────────────────
  const compiled = compileQuery(args.query)
  const fromBound = parseTimeBound(args.from, now)
  // to 的纯日期按「包含当天」处理，避免 from/to 同日时退化成零宽窗口。
  const toBound = parseTimeBound(args.to, now, { endOfDay: true })
  if (fromBound !== null && 'error' in fromBound) {
    return { text: `${status}\n\n${fromBound.error}`, mode: 'error', matched: 0, shown: 0, nextOffset: null }
  }
  if (toBound !== null && 'error' in toBound) {
    return { text: `${status}\n\n${toBound.error}`, mode: 'error', matched: 0, shown: 0, nextOffset: null }
  }
  const fromValue = fromBound === null ? undefined : fromBound.value
  const toValue = toBound === null ? undefined : toBound.value

  const hasFilter = compiled !== null || fromValue !== undefined || toValue !== undefined
  if (!hasFilter) {
    return {
      text: `${status}\n\n用 query 搜关键词（* 通配，空格表示同时包含，| 表示或），`
        + '或用 from/to 限定时间，或用 cursor 读某条消息前后的对话。',
      mode: 'status',
      matched: messages.length,
      shown: 0,
      nextOffset: null,
    }
  }

  const matched = messages.filter((item) => {
    if (fromValue !== undefined && !(item.time >= fromValue)) return false
    if (toValue !== undefined && !(item.time <= toValue)) return false
    if (compiled !== null && !matchesQuery(`${item.role} ${item.text}`, compiled)) return false
    return true
  })

  const describeFilter = []
  if (compiled !== null) describeFilter.push(`关键词「${compiled.source}」`)
  if (fromValue !== undefined) describeFilter.push(`不早于 ${formatTimeBound(fromValue)}`)
  if (toValue !== undefined) describeFilter.push(`不晚于 ${formatTimeBound(toValue)}`)
  const filterText = describeFilter.join('，')

  if (matched.length === 0) {
    return {
      text: `${status}\n\n未匹配到任何内容（${filterText}，scope=${scope}）。\n`
        + '可以放宽关键词、去掉 from/to，或把 scope 改成 "all" 再试。',
      mode: 'search',
      matched: 0,
      shown: 0,
      nextOffset: null,
    }
  }

  const page = matched.slice(offset, offset + limit)
  if (page.length === 0) {
    return {
      text: `${status}\n\n共匹配 ${matched.length} 条（${filterText}），但 offset=${offset} 已超出范围。`,
      mode: 'search',
      matched: matched.length,
      shown: 0,
      nextOffset: null,
    }
  }

  const lines = [
    status,
    '',
    `匹配 ${matched.length} 条（${filterText}，scope=${scope}）：`,
  ]
  for (const item of page) lines.push(renderLine(item, false))
  const nextOffset = offset + page.length < matched.length ? offset + page.length : null
  if (nextOffset !== null) {
    lines.push('', `还有 ${matched.length - nextOffset} 条未显示，用 offset=${nextOffset} 继续；`
      + '或用 cursor=<#编号> 查看某条前后的对话。')
  } else {
    lines.push('', '已经到底；可用 cursor=<#编号> 查看某条前后的对话。')
  }
  return {
    text: lines.join('\n') + clampNote,
    mode: 'search',
    matched: matched.length,
    shown: page.length,
    nextOffset,
  }
}
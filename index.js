/**
 * 会话截断 — Host 半侧。
 *
 * 提供 `/rewind` 指令与 `session_rewind_recall` 工具：
 * - `/rewind` 把模型可见上下文截断到指定位置，历史记录完整保留；
 * - 找回工具支持状态清单、关键词检索、时间筛选与以某条为中心的前后展开。
 *
 * 可选的 schemastery 与 tokenMeter 都按「解析不到则降级」处理，
 * 因此本文件在 DSH 之外（例如纯 Node 跑单测）也能被加载。
 */

import {
  REWIND_USAGE,
  parseRewindArgs,
  selectTruncateRange,
} from './range.js'
import {
  describeError,
  findOpenTurn,
  isCompactionLocked,
  isTruncateCheckpointEvent,
  truncateSession,
} from './truncate.js'
import {
  DEFAULT_LIMIT,
  DEFAULT_MESSAGE_CHARS,
  MAX_LIMIT,
  buildRecallResponse,
  listTruncations,
} from './recall.js'

/** Cordis 插件名。 */
export const name = 'session-rewind'

/** 只需要命令注册表；tools 缺失时只跳过找回工具。 */
export const inject = ['commands']

/** `/rewind` 的描述文案，按语言取。 */
const REWIND_DESCRIPTIONS = {
  zh: '在不删除会话历史记录的情况下，截断较旧的对话上下文',
  en: 'Truncate older conversation context without deleting session history',
}

/** schemastery 是可选依赖：解析不到时不导出 Config，插件仍可运行。 */
let z
try {
  z = (await import('@deepseek-ai/schemastery')).default
} catch {
  z = undefined
}

/** 配置形状；schemastery 不可用时省略。 */
export const Config = z === undefined || typeof z.object !== 'function'
  ? undefined
  : z.object({
      recallLimit: z.number().step(1).min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
      recallMaxChars: z.number().step(1).min(200).max(20000).default(DEFAULT_MESSAGE_CHARS),
      descriptionLanguage: z.union(['auto', 'zh', 'en']).default('auto'),
    })

/**
 * 决定 `/rewind` 描述用哪种语言。
 *
 * DSH 的界面语言偏好存在原生壳的 IPC 桥里，宿主侧服务拿不到；
 * 因此 `auto` 退而读取宿主进程自身的区域设置（`Intl`），
 * 需要精确控制时用配置项显式指定 zh / en。
 * @param {Record<string, unknown>} config 已解析配置
 * @returns {'zh' | 'en'} 目标语言
 */
export function resolveDescriptionLanguage(config) {
  const requested = config?.descriptionLanguage
  if (requested === 'zh' || requested === 'en') return requested
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) return 'zh'
  } catch {
    // 取不到区域设置时用英文。
  }
  return 'en'
}

/** 读配置并归一化，缺项走默认值。 */
function resolveConfig(rawConfig) {
  const config = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
  const limit = Number.isSafeInteger(config.recallLimit) && config.recallLimit > 0
    ? Math.min(config.recallLimit, MAX_LIMIT)
    : DEFAULT_LIMIT
  const maxChars = Number.isSafeInteger(config.recallMaxChars) && config.recallMaxChars >= 200
    ? config.recallMaxChars
    : DEFAULT_MESSAGE_CHARS
  return { limit, maxChars, config }
}

/** 找回工具给模型的说明，要点是多轮批量调用与各类检索能力。 */
const RECALL_TOOL_DESCRIPTION = [
  'Read back conversation that /rewind removed from the model context, or search this session\'s earlier messages.',
  'The full transcript stays on local disk; nothing is sent unless you call this tool.',
  '',
  'Call it with no arguments to learn how many truncations happened and when.',
  'Use `query` to search: `*` is a wildcard, space-separated words must all appear, and `|` means OR',
  '(so "blue green", "deploy|release", "conf*" behave like SQL LIKE with AND / OR).',
  'Narrow by time with `from`/`to` (absolute like 2026-11-30 20:00, or relative like 30m, 2h, 3d).',
  'Set `scope: "all"` to also search history that is still in context.',
  'Every result is tagged `#seq`; pass that number as `cursor` to read `before`/`after` messages around it',
  '(max 100 each). `cursor` is its own mode: it cannot be combined with query/from/to, and limit/offset do not apply.',
  'Invalid arguments are rejected with an explanation instead of being silently ignored.',
  '',
  'When you need several separate windows, call this tool several times in the same turn',
  '(it is concurrency-safe) instead of one narrow call followed by long commentary.',
].join('\n')

/**
 * 按 seq 顺序取回整份会话日志。
 * @param {{ seq: number, eventAt: (seq: number) => unknown }} session 会话
 * @returns {any[]} 事件数组，下标即 seq
 */
function collectEvents(session) {
  const total = typeof session.seq === 'number' ? session.seq : 0
  const events = new Array(total)
  for (let seq = 0; seq < total; seq += 1) events[seq] = session.eventAt(seq)
  return events
}

/**
 * 估算被截断内容的 token 数。
 *
 * 优先用宿主的 tokenMeter（与压缩使用同一套估算，读数一致）；
 * 不可用时退回「字符数 / 4」的粗估，只用于展示。
 * @param {object} ctx Cordis 上下文
 * @param {object} session 会话
 * @param {readonly number[]} shadowedSeqs 被截断节点
 * @returns {number} 非负整数估值
 */
function estimateTokens(ctx, session, shadowedSeqs) {
  try {
    const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
    if (meter !== undefined && typeof meter.measure === 'function') {
      const measurement = meter.measure(session)
      const bySeq = new Map()
      for (const node of measurement?.nodes ?? []) bySeq.set(node.seq, node)
      let total = 0
      let complete = true
      for (const seq of shadowedSeqs) {
        const node = bySeq.get(seq)
        if (node === undefined) {
          complete = false
          break
        }
        total += Number.isFinite(node.heuristicTokens) ? node.heuristicTokens : Math.max(0, node.tokens ?? 0)
      }
      if (complete && total >= 0) return Math.round(total)
    }
  } catch {
    // 降级到粗估。
  }
  let chars = 0
  for (const seq of shadowedSeqs) {
    try {
      chars += JSON.stringify(session.eventAt(seq)?.data ?? '').length
    } catch {
      // 单个事件不可序列化时忽略它。
    }
  }
  return Math.max(0, Math.ceil(chars / 4))
}

/**
 * 执行一次 `/rewind`。
 * @param {object} ctx Cordis 上下文
 * @param {{ agent: object, rawInput: string, commandId: string }} invocation 命令调用
 * @returns {Promise<{ kind: 'success'|'error', text: string, sourceEventSeq?: number }>}
 */
async function runRewind(ctx, invocation) {
  const parsed = parseRewindArgs(invocation.rawInput)
  if ('error' in parsed) return { kind: 'error', text: parsed.error }

  const agent = invocation.agent
  const session = agent?.session
  if (session === undefined) return { kind: 'error', text: '找不到当前会话。' }

  // 截断会改动 surface，必须等回合结束，避免与流式写入竞争。
  if (findOpenTurn(session) !== null) {
    return { kind: 'error', text: '当前回合仍在进行，请等它结束后再截断。' }
  }
  if (isCompactionLocked(session)) {
    return { kind: 'error', text: '已有压缩正在进行，请稍后再试。' }
  }

  let range
  try {
    range = selectTruncateRange({
      nodes: session.surface.nodes,
      eventAt: seq => session.eventAt(seq),
      uptoSeq: parsed.uptoSeq,
    })
  } catch (error) {
    return { kind: 'error', text: `无法计算截断区间：${describeError(error)}` }
  }
  if (range === null) {
    return {
      kind: 'error',
      text: '没有可截断的内容：区间为空，或端点无法落在不拆散工具调用的安全切点上。',
    }
  }
  // 已经截断到只剩上一个检查点：再截一次只会覆盖旧标记，不产生任何节省。
  if (range.shadowedSeqs.length === 1
    && isTruncateCheckpointEvent(session.eventAt(range.shadowedSeqs[0]))) {
    return { kind: 'error', text: '当前上下文已经截断到最新位置，没有更多可截断的内容。' }
  }

  try {
    const shadowedTokenCount = estimateTokens(ctx, session, range.shadowedSeqs)
    const result = truncateSession({
      session,
      range,
      shadowedTokenCount,
      sourceCommandId: invocation.commandId,
    })
    return {
      kind: 'success',
      text: `已从上下文截断 ${result.shadowedSeqs.length} 条内容（约 ${result.shadowedTokenCount} tokens），`
        + '完整历史仍保留在本地。',
      sourceEventSeq: result.summarySeq,
    }
  } catch (error) {
    return { kind: 'error', text: `截断失败：${describeError(error)}` }
  }
}

/**
 * 执行一次查回查询。
 * @param {object} session 会话
 * @param {Record<string, unknown>} args 工具入参
 * @param {{ limit: number, maxChars: number }} resolved 已解析配置
 * @returns {string} 供模型阅读的纯文本
 */
function runRecall(session, args, resolved) {
  const events = collectEvents(session)
  const truncations = listTruncations(events)
  const derived = new Map()
  const deriveMessage = (event) => {
    if (derived.has(event.seq)) return derived.get(event.seq)
    let message = null
    try {
      message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null
    } catch {
      message = null
    }
    derived.set(event.seq, message)
    return message
  }

  const response = buildRecallResponse({
    events,
    surfaceSeqs: new Set(session.surface.nodes),
    truncations,
    deriveMessage,
    args,
    limits: { limit: resolved.limit, maxChars: resolved.maxChars },
    now: Date.now(),
  })
  return response.text
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const resolved = resolveConfig(rawConfig)
  const language = resolveDescriptionLanguage(rawConfig)

  ctx.commands.register({
    definitionId: 'dsh-session-rewind/rewind',
    name: 'rewind',
    description: REWIND_DESCRIPTIONS[language],
    input: { hint: '--upto <seq>（省略则截断全部）' },
    handler: invocation => runRewind(ctx, invocation),
  })

  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (tools === undefined || typeof tools.register !== 'function') return

  tools.register({
    name: 'session_rewind_recall',
    description: RECALL_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword expression. `*` is a wildcard; space-separated words must all appear (AND); '
            + '`|` separates alternatives (OR). Example: "blue green", "deploy|release", "conf*".',
        },
        from: {
          type: 'string',
          description: 'Earliest message time. Relative (30m, 2h, 3d), absolute (2026-11-30 20:00), '
            + 'or a local date period: 2026-11-30 / 2026-11 / 2026 (start of that period).',
        },
        to: {
          type: 'string',
          description: 'Latest message time. Same forms as `from`; a bare date period means the whole '
            + 'period (2026-11 covers the entire month).',
        },
        scope: {
          type: 'string',
          enum: ['truncated', 'all'],
          description: 'truncated (default) searches only content removed from the model context; '
            + 'all also searches messages still in context.',
        },
        cursor: {
          type: 'string',
          description: 'A result\'s #seq number. Returns that message plus `before`/`after` neighbours. '
            + 'Cannot be combined with query/from/to — use one mode per call.',
        },
        before: {
          type: 'integer',
          description: `How many messages before \`cursor\` to return (default 8, max ${MAX_LIMIT}).`,
        },
        after: {
          type: 'integer',
          description: `How many messages after \`cursor\` to return (default 8, max ${MAX_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          description: 'Skip this many matches (default 0), for paging large result sets.',
        },
        limit: {
          type: 'integer',
          description: `Maximum matches to return (default ${resolved.limit}, max ${MAX_LIMIT}, must be > 0).`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const agent = exec?.agent
      if (agent?.session === undefined) return '找不到发起调用的会话，无法查回。'
      return runRecall(agent.session, args ?? {}, resolved)
    },
  })
}

export { REWIND_USAGE }
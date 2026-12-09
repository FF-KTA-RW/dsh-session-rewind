/**
 * 会话截断 — Client 半侧。
 *
 * 两处入口：
 * 1. `conversation.chat.assistant-actions`：每条已完成回答下方的「截断」按钮，
 *    二次确认后调用宿主命令 `/rewind --upto <seq>`，与指令共用同一份宿主实现。
 * 2. `conversation.chat.turnTail`：截断所在回合尾部的徽标，用自定义中文文案
 *    补足宿主折叠行标题无法改成「已截断」的缺口。
 *
 * 数据只读：按钮拿不到写入能力，一切改动都由宿主命令完成。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-rewind',
  factory: (require) => {
    const NS = 'session-rewind'

    // 与 marker.js 的 TRUNCATE_SUMMARY_PREFIX 必须逐字一致，
    // 由 test/marker.test.mjs 断言两端没有漂移。
    const TRUNCATE_SUMMARY_PREFIX = '[session-rewind] '

    const React = require('react')
    const E = React.createElement

    /** 可选：有 react-dom 时用真正的居中弹窗，否则退化为内联确认条。 */
    let createPortal
    try {
      const reactDom = require('react-dom')
      createPortal = typeof reactDom?.createPortal === 'function' ? reactDom.createPortal : undefined
    } catch {
      createPortal = undefined
    }

    /** 缺席 useChat 时的安全替代，保持 hook 调用次数稳定。 */
    function useNoopSelector() {
      return undefined
    }

    const STYLE = `
.dsh-truncate-action{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));border-radius:6px;background:transparent;color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}
.dsh-truncate-action:hover:not(:disabled){background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.12));color:var(--dsw-alias-text-primary,inherit)}
.dsh-truncate-action:disabled{opacity:.45;cursor:not-allowed}
.dsh-truncate-error{color:var(--dsw-alias-danger,#d33);font-size:12px;margin-left:6px}
.dsh-truncate-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.42)}
.dsh-truncate-dialog{width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:18px 20px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));background:var(--dsw-alias-bg-primary,#fff);color:var(--dsw-alias-text-primary,inherit);box-shadow:0 12px 40px rgba(0,0,0,.28);font-size:14px;line-height:1.6}
.dsh-truncate-dialog-title{font-weight:600;margin-bottom:8px}
.dsh-truncate-dialog-body{margin:0 0 6px}
.dsh-truncate-dialog-hint{margin:0;font-size:12px;opacity:.68}
.dsh-truncate-dialog-error{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-danger,#d33)}
.dsh-truncate-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.dsh-truncate-btn{height:30px;padding:0 14px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));background:transparent;color:inherit;font-size:13px;cursor:pointer}
.dsh-truncate-btn:disabled{opacity:.5;cursor:not-allowed}
.dsh-truncate-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#2b6cff);color:#fff;font-weight:600}
.dsh-truncate-inline{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:6px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));font-size:12px}
.dsh-truncate-badge{display:inline-flex;align-items:center;gap:6px;margin:4px 0 2px;font-size:12px;opacity:.72}
`

    /**
     * 判断一个 Chat 节点是否是本插件写入的截断标记。
     * @param {unknown} node Chat 节点
     * @returns {boolean} 命中时为 true
     */
    function isTruncateNode(node) {
      if (node === null || typeof node !== 'object') return false
      if (node.kind !== 'compaction') return false
      const summary = node.data?.summary
      return typeof summary === 'string' && summary.startsWith(TRUNCATE_SUMMARY_PREFIX)
    }

    /**
     * 确认弹窗（可选 portal）。
     * @param {object} props
     */
    function ConfirmDialog({ onConfirm, onCancel, busy, error }) {
      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onCancel()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onCancel])

      const stop = event => event.stopPropagation()
      const dialog = E('div', {
        className: 'dsh-truncate-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '会话截断确认',
        onClick: stop,
      },
      E('div', { className: 'dsh-truncate-dialog-title' }, '会话截断'),
      E('p', { className: 'dsh-truncate-dialog-body' }, '点击“确定”将截断本条及之前的对话内容。'),
      E('p', { className: 'dsh-truncate-dialog-hint' }, '历史记录仍会保留在本地，只是不再进入模型上下文，需要时可让 AI 查回。'),
      error === undefined || error === null
        ? null
        : E('p', { className: 'dsh-truncate-dialog-error', role: 'alert' }, String(error)),
      E('div', { className: 'dsh-truncate-dialog-actions' },
        E('button', { type: 'button', className: 'dsh-truncate-btn', onClick: onCancel, disabled: busy }, '取消'),
        E('button', {
          type: 'button',
          className: 'dsh-truncate-btn dsh-truncate-btn-primary',
          onClick: onConfirm,
          disabled: busy,
        }, busy ? '截断中…' : '确定')))

      const overlay = E('div', { className: 'dsh-truncate-overlay', onClick: onCancel }, dialog)
      if (createPortal === undefined || typeof document === 'undefined') return overlay
      return createPortal(overlay, document.body)
    }

    /**
     * 「截断」按钮：把当前回答映射回 surface 节点 seq，再交给宿主命令。
     * @param {object} props 槽位 props
     */
    function TruncateAction(props) {
      const { messageId, useChat, runRewind, sessionId } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector

      // finalNode.seq 是 durable 的 assistant/message 事件 seq，本身就是 surface 节点；
      // anchorSeq 只是 Chat 流程锚点，不保证等于 surface 节点。
      const seq = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined || messageId === undefined) return undefined
        for (const node of snapshot.nodes.values()) {
          if (node?.kind !== 'assistant-step') continue
          const finalNode = node.data?.finalNode
          if (finalNode?.messageId === messageId && typeof finalNode.seq === 'number') return finalNode.seq
        }
        return undefined
      })

      const [confirming, setConfirming] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)

      const available = typeof seq === 'number' && typeof sessionId === 'string'
        && typeof runRewind === 'function'

      const cancel = React.useCallback(() => {
        if (busy) return
        setConfirming(false)
        setError(undefined)
      }, [busy])

      const confirm = React.useCallback(() => {
        if (busy) return
        setBusy(true)
        setError(undefined)
        Promise.resolve()
          .then(() => runRewind(sessionId, seq))
          .then(() => { setConfirming(false) })
          .catch((cause) => { setError(cause instanceof Error ? cause.message : String(cause)) })
          .finally(() => { setBusy(false) })
      }, [busy, runRewind, sessionId, seq])

      if (!available) return null

      return E(React.Fragment, null,
        E('button', {
          type: 'button',
          className: 'dsh-truncate-action',
          title: '截断本条及之前的对话内容，节省上下文 token',
          'aria-label': '截断到这条回答',
          'data-dsh-truncate': 'action',
          onClick: () => { setConfirming(true) },
        }, '✂ 截断'),
        confirming
          ? E(ConfirmDialog, { onConfirm: confirm, onCancel: cancel, busy, error })
          : error === undefined
            ? null
            : E('span', { className: 'dsh-truncate-error', role: 'alert' }, String(error)))
    }

    /**
     * 截断徽标：只在发生过截断的那个回合尾部渲染。
     * @param {object} props 槽位 props
     */
    function TruncateBadge(props) {
      const { turn, useChat } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector
      const turnNumber = turn?.turn

      const hasMarker = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined) return false
        if (typeof turnNumber !== 'number') return false
        const keys = snapshot.locations.getTurn(turnNumber)
        if (!Array.isArray(keys)) return false
        for (const key of keys) {
          if (isTruncateNode(snapshot.nodes.get(key))) return true
        }
        return false
      })

      if (hasMarker !== true) return null
      return E('div', { className: 'dsh-truncate-badge', 'data-dsh-truncate': 'badge' },
        E('span', { 'aria-hidden': true }, '⌁'),
        E('span', null, '以上对话已从上下文截断'))
    }

    /**
     * @param {object} ctx Client 上下文
     */
    function apply(ctx) {
      const resolve = (key) => {
        try {
          return ctx.get(key)
        } catch {
          return undefined
        }
      }

      const slots = resolve('slots')
      if (slots === undefined || typeof slots.register !== 'function') return

      if (typeof document !== 'undefined') {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-truncate', 'style')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, `${NS}: styles`)
      }

      /**
       * 通过宿主命令执行截断：按钮与 `/rewind` 共用同一份实现。
       *
       * `remote` 是带注入守卫的代理，`remote.commands` 是**独立的注入键**：
       * 只声明 `remote` 而未声明 `remote.commands` 时读取该属性会抛
       * `cannot get property "remote.commands" without inject`。
       * 插件级 inject 已声明两者（与 dsh-client-ui-commands 自身的写法一致）。
       * @param {string} sessionId 会话 id
       * @param {number} seq 截断到该 surface 节点 seq
       * @returns {Promise<unknown>}
       */
      const runRewind = async (sessionId, seq) => {
        const result = await ctx.remote.commands.execute(sessionId, `/rewind --upto ${seq}`, [])
        if (result !== undefined && result !== null && result.ok === false) {
          const code = result.error?.code ?? 'unknown'
          const message = result.error?.message ?? '命令执行失败'
          throw new Error(`${message}（${code}）`)
        }
        return result
      }

      ctx.effect(() => slots.inject('conversation.chat.assistant-actions', () => slots.register({
        name: 'conversation.chat.assistant-actions',
        id: `${NS}.action`,
        order: 60,
        inject: () => ({ runRewind }),
      }, TruncateAction)), `${NS}: assistant action`)

      ctx.effect(() => slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: `${NS}.badge`,
        order: 60,
      }, TruncateBadge)), `${NS}: turn tail badge`)
    }

    return { name: NS, inject: ['slots', 'remote', 'remote.commands'], apply }
  },
})
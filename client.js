window.__ModuleLoader__.load({
  id: 'handoff-continue',
  factory(require) {
    const { createElement: h, useState, useSyncExternalStore } = require('react')
    const POLL_INTERVAL_MS = 400
    const COMMAND = 'handoff-continue'
    const COMMAND_SLOT = 'conversation.chat.commandview'
    const TERMINAL_ICON = 'dsw-icon-api-outline-regular'

    const rowStyles = `
      .handoff-continue-row {
        display: flex;
        position: relative;
        align-items: center;
        min-width: 0;
        overflow: hidden;
        height: calc(24px + var(--dsh-content-font-delta, 0px));
        color: var(--dsw-alias-label-tertiary);
        font-size: var(--dsh-content-font-size-secondary, 13px);
        line-height: calc(24px + var(--dsh-content-font-delta, 0px));
        transition: color 100ms ease;
      }
      .handoff-continue-row[role=button] { cursor: pointer; }
      .handoff-continue-leading {
        display: inline-flex;
        position: relative;
        flex: none;
        align-items: center;
        justify-content: center;
        width: calc(16px + var(--dsh-content-font-delta, 0px));
        height: calc(16px + var(--dsh-content-font-delta, 0px));
        margin-right: 6px;
      }
      .handoff-continue-leading svg {
        width: calc(14px + var(--dsh-content-font-delta, 0px));
        height: calc(14px + var(--dsh-content-font-delta, 0px));
      }
      .handoff-continue-chevron {
        position: absolute;
        opacity: 0;
      }
      .handoff-continue-row[aria-expanded=false] svg { transition: opacity 100ms ease; }
      @media (hover: hover) {
        .handoff-continue-row:hover { color: var(--dsw-alias-label-secondary); }
        .handoff-continue-row[aria-expanded=false]:hover [data-icon="${TERMINAL_ICON}"] { opacity: 0; }
        .handoff-continue-row:hover .handoff-continue-chevron { opacity: 1; }
      }
      .handoff-continue-title { flex: none; font-weight: 400; }
      .handoff-continue-separator {
        flex: none;
        width: 2px;
        height: 2px;
        margin: 0 8px;
        border-radius: 1px;
        background: var(--dsw-alias-label-caption);
      }
      .handoff-continue-summary {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .handoff-continue-details {
        max-height: 260px;
        margin: 4px 0 4px 4px;
        padding: 12px 16px;
        overflow: auto;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg);
        background: var(--dsw-alias-markdown-code-block);
        color: var(--dsw-alias-label-primary);
        font: var(--dsw-font-markdown-code-block-small);
        white-space: pre-wrap;
      }
      .handoff-continue-summary[data-error], .handoff-continue-details[data-error] {
        color: var(--dsw-alias-state-error-primary);
      }
      .handoff-continue-status {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }
      .handoff-continue-spinner {
        animation: handoff-continue-spin 0.96s steps(8) infinite;
      }
      @keyframes handoff-continue-spin { to { transform: rotate(1turn); } }
      @media (prefers-reduced-motion: reduce) {
        .handoff-continue-row, .handoff-continue-row[aria-expanded=false] svg { transition: none; }
        .handoff-continue-spinner { animation: none; }
      }
    `

    function icon(name, className) {
      return h('svg', { width: 14, height: 14, className, 'aria-hidden': true, 'data-icon': name },
        h('use', { href: `#${name}` }))
    }

    const spinner = h('svg', {
      className: 'handoff-continue-spinner', viewBox: '0 0 16 16', 'aria-hidden': true,
      stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round',
    }, [1, .85, .71, .57, .44, .33, .23, .15].map((opacity, index) => h('path', {
      key: index, d: 'M8 4.3V1.15', opacity, transform: `rotate(${-45 * index} 8 8)`,
    })))

    function HandoffCommand({ node, t, generating }) {
      const [expanded, setExpanded] = useState(false)
      const running = node.outcome === null
      const failed = node.outcome?.kind === 'error'
      const text = node.outcome?.text
      const summary = text ?? t(running ? 'command.running' : failed ? 'command.failed' : 'command.done')
      const title = node.name ?? t('command.title')
      const expandable = text?.includes('\n') === true
      const open = expandable && expanded
      const toggle = () => setExpanded(value => !value)
      const rowActions = expandable ? {
        role: 'button', tabIndex: 0, 'aria-expanded': open,
        onClick: toggle,
        onKeyDown(event) {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          toggle()
        },
      } : {}
      const error = failed || undefined
      const status = failed ? 'row.failed' : running || generating ? 'row.running' : undefined

      return h('div', { 'data-variant': 'others', 'data-state': running ? 'running' : failed ? 'error' : 'ok' },
        h('style', { href: 'handoff-continue-command-row', precedence: 'default' }, rowStyles),
        h('div', { className: 'handoff-continue-row', ...rowActions },
          h('span', { className: 'handoff-continue-leading' },
            generating ? spinner : icon(open ? 'dsw-icon-chevron-up-outline-regular' : TERMINAL_ICON),
            expandable && !open && !generating
              ? icon('dsw-icon-chevron-down-outline-regular', 'handoff-continue-chevron')
              : null),
          h('span', { className: 'handoff-continue-title' }, title),
          h('span', { className: 'handoff-continue-separator', 'aria-hidden': true }),
          h('span', { className: 'handoff-continue-summary', 'data-error': error }, summary),
          status ? h('span', { className: 'handoff-continue-status' }, t(status)) : null),
        open ? h('pre', { className: 'handoff-continue-details', 'data-error': error }, text) : null)
    }

    function apply(ctx) {
      const sessions = ctx.sessions ?? ctx.get('sessions')
      const uiWorkspace = ctx.uiWorkspace ?? ctx.get('uiWorkspace')
      const entries = new Map()
      const listeners = new Set()
      let disposed = false

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function notify() {
        for (const listener of listeners) listener()
      }

      function CommandRow({ sessionId, node, t }) {
        const generating = useSyncExternalStore(subscribe, () => {
          const text = entries.get(sessionId)?.generatingText
          return text !== undefined && node.outcome?.kind === 'success' && node.outcome.text === text
        })
        return h(HandoffCommand, { node, t, generating })
      }

      function report(message, detail) {
        const text = detail instanceof Error
          ? detail.message
          : typeof detail === 'string'
            ? detail
            : JSON.stringify(detail)
        console.error(`[handoff-continue] ${message}${text ? `：${text}` : ''}`)
      }

      function mainViewId() {
        const snapshot = sessions?.list?.getSnapshot?.()
        const byId = snapshot?.byId
        if (!byId || typeof byId !== 'object') return undefined
        for (const [id, entry] of Object.entries(byId)) {
          if ((entry?.retainedBy?.mainView ?? 0) > 0) return id
        }
        return undefined
      }

      function cancel(item) {
        if (item.timer !== undefined) {
          clearTimeout(item.timer)
          item.timer = undefined
        }
        if (item.fetch !== undefined) {
          item.fetch.abort()
          item.fetch = undefined
        }
      }

      function remove(sourceSessionId) {
        const item = entries.get(sourceSessionId)
        if (item === undefined) return
        cancel(item)
        entries.delete(sourceSessionId)
        if (item.generatingText !== undefined) notify()
      }

      function openTarget(item) {
        if (typeof item.newSessionId !== 'string' || item.newSessionId.length === 0) return
        try {
          uiWorkspace.openSession(item.newSessionId)
        } catch (error) {
          report('打开新会话失败', error)
        }
      }

      function finishItem(item) {
        if (item.autoChecked) return
        item.autoChecked = true
        if (typeof item.newSessionId !== 'string' || item.newSessionId.length === 0) {
          report('交接完成，但没有返回新会话标识')
          remove(item.sourceSessionId)
          return
        }
        const current = mainViewId()
        if (current === undefined || current === item.sourceSessionId) {
          openTarget(item)
        }
        remove(item.sourceSessionId)
      }

      function applyState(item, value) {
        if (disposed || entries.get(item.sourceSessionId) !== item) return
        item.newSessionId = typeof value.newSessionId === 'string' && value.newSessionId.length > 0
          ? value.newSessionId
          : undefined
        if (value.state === 'FAILED') {
          report('交接失败', {
            stage: value.failedState,
            error: value.error,
          })
          remove(item.sourceSessionId)
          return
        }
        if (value.state === 'COMPLETED') {
          finishItem(item)
          return
        }
        if (value.state !== 'GENERATING' && item.generatingText !== undefined) {
          item.generatingText = undefined
          notify()
        }
        schedulePoll(item)
      }

      function failItem(item, error) {
        if (disposed || entries.get(item.sourceSessionId) !== item) return
        report('查询交接状态失败', error)
        remove(item.sourceSessionId)
      }

      async function poll(item) {
        if (disposed || entries.get(item.sourceSessionId) !== item) return
        const controller = new AbortController()
        item.fetch = controller
        try {
          const response = await fetch(
            '/handoff-continue/api/state?sessionId=' + encodeURIComponent(item.sourceSessionId),
            {
              method: 'GET',
              headers: { accept: 'application/json' },
              cache: 'no-store',
              credentials: 'same-origin',
              signal: controller.signal,
            },
          )
          if (!response.ok) {
            let detail
            try {
              detail = (await response.json())?.error?.message
            } catch {
              detail = undefined
            }
            throw new Error(typeof detail === 'string' && detail.length > 0 ? detail : `HTTP ${response.status}`)
          }
          const body = await response.json()
          if (!body || body.ok !== true || !body.value || typeof body.value.state !== 'string') {
            throw new Error('invalid handoff state response')
          }
          applyState(item, body.value)
        } catch (error) {
          if (controller.signal.aborted) return
          failItem(item, error)
        } finally {
          if (item.fetch === controller) item.fetch = undefined
        }
      }

      function schedulePoll(item) {
        if (disposed || entries.get(item.sourceSessionId) !== item) return
        if (item.timer !== undefined) return
        item.timer = setTimeout(() => {
          item.timer = undefined
          if (disposed || entries.get(item.sourceSessionId) !== item) return
          void poll(item)
        }, POLL_INTERVAL_MS)
      }

      function track(sourceSessionId, text) {
        remove(sourceSessionId)
        const item = {
          sourceSessionId,
          generatingText: text,
          newSessionId: undefined,
          autoChecked: false,
          timer: undefined,
          fetch: undefined,
        }
        entries.set(sourceSessionId, item)
        if (text !== undefined) notify()
        void poll(item)
      }

      ctx.slots.inject(COMMAND_SLOT, () => ctx.slots.register({
        name: COMMAND_SLOT, key: COMMAND, locale: 'chat',
      }, CommandRow))

      ctx.effect(() => {
        const stop = ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== COMMAND || result?.kind !== 'success') return
          track(sessionId, result.text)
        })
        return () => {
          disposed = true
          if (typeof stop === 'function') stop()
          for (const item of entries.values()) cancel(item)
          entries.clear()
          notify()
        }
      })
    }

    const inject = ['sessions', 'uiWorkspace', 'slots']
    return { apply, inject }
  },
})

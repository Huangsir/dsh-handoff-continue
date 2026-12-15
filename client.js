window.__ModuleLoader__.load({
  id: 'handoff-continue',
  factory(require) {
    const React = require('react')

    const NS = 'handoff-continue'
    const POLL_INTERVAL_MS = 400
    const STYLE = `
.handoff-continue-stack {
  position: fixed;
  top: 56px;
  right: 16px;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, calc(100vw - 32px));
  pointer-events: none;
}
.handoff-continue-card {
  box-sizing: border-box;
  pointer-events: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  padding: 12px;
  background: var(--dsw-alias-bg-layer-3);
  box-shadow: var(--dsw-shadow-lv3);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
}
.handoff-continue-title {
  margin-bottom: 4px;
  font-size: 13px;
  font-weight: 600;
}
.handoff-continue-status {
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}
.handoff-continue-error {
  margin-top: 6px;
  color: var(--dsw-alias-state-error-primary, #dc2626);
  white-space: pre-wrap;
  word-break: break-word;
}
.handoff-continue-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
}
.handoff-continue-button {
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 6px;
  padding: 4px 10px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
}
.handoff-continue-button:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.handoff-continue-button[data-primary="true"] {
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
}
`

    const zh = {
      inProgress: '正在交接',
      regionLabel: '交接状态',
      completed: '交接完成',
      failed: '交接失败',
      generating: '正在生成交接内容…',
      fileReady: '交接文件已写入，正在归档当前会话…',
      sourceArchived: '已归档当前会话，正在创建新会话…',
      newSessionCreated: '新会话已创建，正在恢复标题与模型…',
      newSessionInitialized: '交接内容已发送，正在处理补充消息…',
      completedAway: '源会话已归档，新会话已经就绪；当前正在查看其他聊天。',
      failedAt: '失败阶段：{stage}',
      stageGenerating: '生成交接内容',
      stageFileReady: '写入交接文件或归档当前会话',
      stageSourceArchived: '创建新会话',
      stageNewSessionCreated: '恢复新会话配置或投递交接内容',
      stageNewSessionInitialized: '投递补充消息',
      stageUnknown: '处理交接',
      missingTarget: '交接已完成，但没有返回新会话标识。',
      openUnverified: '已请求切换到新会话，但当前仍停留在此聊天。',
      openFailed: '打开新会话失败：{error}',
      open: '打开新会话',
      close: '关闭',
    }
    const en = {
      inProgress: 'Handing off session',
      regionLabel: 'Handoff status',
      completed: 'Handoff complete',
      failed: 'Handoff failed',
      generating: 'Generating the handoff…',
      fileReady: 'Handoff saved. Archiving the current session…',
      sourceArchived: 'Current session archived. Creating a new session…',
      newSessionCreated: 'New session created. Restoring title and model…',
      newSessionInitialized: 'Handoff sent. Delivering follow-up messages…',
      completedAway: 'The source session is archived and the new session is ready while you are viewing another chat.',
      failedAt: 'Failed during: {stage}',
      stageGenerating: 'Generating the handoff',
      stageFileReady: 'Saving the handoff or archiving the current session',
      stageSourceArchived: 'Creating the new session',
      stageNewSessionCreated: 'Restoring the new session or delivering the handoff',
      stageNewSessionInitialized: 'Delivering follow-up messages',
      stageUnknown: 'Handoff processing',
      missingTarget: 'The handoff completed without a new session id.',
      openUnverified: 'The switch was requested, but this chat is still displayed.',
      openFailed: 'Could not open the new session: {error}',
      open: 'Open new session',
      close: 'Close',
    }

    const STATE_KEYS = {
      GENERATING: 'generating',
      FILE_READY: 'fileReady',
      SOURCE_ARCHIVED: 'sourceArchived',
      NEW_SESSION_CREATED: 'newSessionCreated',
      NEW_SESSION_INITIALIZED: 'newSessionInitialized',
    }
    const STAGE_KEYS = {
      GENERATING: 'stageGenerating',
      FILE_READY: 'stageFileReady',
      SOURCE_ARCHIVED: 'stageSourceArchived',
      NEW_SESSION_CREATED: 'stageNewSessionCreated',
      NEW_SESSION_INITIALIZED: 'stageNewSessionInitialized',
    }

    function messageOf(error) {
      return error instanceof Error && error.message ? error.message : String(error)
    }

    function apply(ctx) {
      const slots = ctx.slots ?? ctx.get('slots')
      const locale = ctx.locale ?? ctx.get('locale')
      const sessions = ctx.sessions ?? ctx.get('sessions')
      const uiWorkspace = ctx.uiWorkspace ?? ctx.get('uiWorkspace')
      const entries = new Map()
      const listeners = new Set()
      let version = 0

      function notify() {
        version += 1
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (error) {
            console.error('[handoff-continue] overlay subscriber failed', error)
          }
        }
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      function getVersion() {
        return version
      }

      const translate = locale.bind(NS)

      ctx.effect(() => locale.register(NS, { zh, en }))

      function mainViewId() {
        const snapshot = sessions?.list?.getSnapshot?.()
        const byId = snapshot?.byId
        if (!byId || typeof byId !== 'object') return undefined
        for (const [id, entry] of Object.entries(byId)) {
          if ((entry?.retainedBy?.mainView ?? 0) > 0) return id
        }
        return undefined
      }

      function mainViewRetained(sessionId) {
        try {
          return (sessions?.retainInfo?.(sessionId)?.getSnapshot?.()?.retainedBy?.mainView ?? 0) > 0
        } catch {
          return false
        }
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
        notify()
      }

      const keyOpenUnverified = Symbol('open-unverified')

      function openTarget(item) {
        if (typeof item.newSessionId !== 'string' || item.newSessionId.length === 0) return
        item.openError = undefined
        try {
          uiWorkspace.openSession(item.newSessionId)
        } catch (error) {
          item.openError = messageOf(error)
          notify()
          return
        }
        if (mainViewRetained(item.newSessionId)) {
          remove(item.sourceSessionId)
          return
        }
        item.openError = keyOpenUnverified
        notify()
      }

      function finishItem(item) {
        if (item.autoChecked) return
        item.autoChecked = true
        if (typeof item.newSessionId !== 'string' || item.newSessionId.length === 0) {
          item.state = 'FAILED'
          item.error = null
          item.missingTarget = true
          notify()
          return
        }
        const current = mainViewId()
        if (current === item.newSessionId) {
          remove(item.sourceSessionId)
          return
        }
        if (current === undefined || current === item.sourceSessionId) {
          item.autoOpened = true
          openTarget(item)
          return
        }
        notify()
      }

      function applyState(item, value) {
        if (entries.get(item.sourceSessionId) !== item) return
        item.state = value.state
        item.newSessionId = typeof value.newSessionId === 'string' && value.newSessionId.length > 0
          ? value.newSessionId
          : undefined
        item.failedState = typeof value.failedState === 'string' ? value.failedState : undefined
        item.error = typeof value.error === 'string' ? value.error : undefined
        item.handoffId = typeof value.handoffId === 'string' ? value.handoffId : undefined
        if (value.state === 'FAILED') {
          notify()
          return
        }
        if (value.state === 'COMPLETED') {
          finishItem(item)
          return
        }
        notify()
        schedulePoll(item)
      }

      function failItem(item, error) {
        if (entries.get(item.sourceSessionId) !== item) return
        item.state = 'FAILED'
        item.failedState = undefined
        item.error = messageOf(error)
        notify()
      }

      async function poll(item) {
        if (entries.get(item.sourceSessionId) !== item) return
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
          if (entries.get(item.sourceSessionId) !== item) return
          failItem(item, error)
        } finally {
          if (item.fetch === controller) item.fetch = undefined
        }
      }

      function schedulePoll(item) {
        if (entries.get(item.sourceSessionId) !== item) return
        if (item.timer !== undefined) return
        item.timer = setTimeout(() => {
          item.timer = undefined
          if (entries.get(item.sourceSessionId) !== item) return
          void poll(item)
        }, POLL_INTERVAL_MS)
      }

      function track(sourceSessionId) {
        const existing = entries.get(sourceSessionId)
        if (existing !== undefined) {
          cancel(existing)
          entries.delete(sourceSessionId)
        }
        const item = {
          sourceSessionId,
          state: 'GENERATING',
          newSessionId: undefined,
          failedState: undefined,
          error: undefined,
          openError: undefined,
          autoChecked: false,
          autoOpened: false,
          timer: undefined,
          fetch: undefined,
        }
        entries.set(sourceSessionId, item)
        notify()
        void poll(item)
      }

      function stateText(item, t) {
        if (item.state === 'FAILED') {
          if (item.failedState !== undefined) {
            const stageKey = STAGE_KEYS[item.failedState]
            return t('failedAt', { stage: t(stageKey ?? 'stageUnknown') })
          }
          if (item.missingTarget) return t('missingTarget')
          if (typeof item.error === 'string' && item.error.length > 0) return item.error
          return t('stageUnknown')
        }
        if (item.state === 'COMPLETED') return t('completedAway')
        return t(STATE_KEYS[item.state] ?? 'generating')
      }

      function openErrorText(item, t) {
        if (item.openError === keyOpenUnverified) return t('openUnverified')
        if (typeof item.openError === 'string' && item.openError.length > 0) {
          return t('openFailed', { error: item.openError })
        }
        return undefined
      }

      function renderCard(item, t) {
        const title = item.state === 'COMPLETED' ? t('completed') : item.state === 'FAILED' ? t('failed') : t('inProgress')
        const status = stateText(item, t)
        const error = item.state === 'FAILED' && item.failedState !== undefined
          && typeof item.error === 'string' && item.error.length > 0
          ? item.error
          : undefined
        const openError = openErrorText(item, t)
        const canOpen = (item.state === 'COMPLETED' || item.state === 'FAILED')
          && typeof item.newSessionId === 'string' && item.newSessionId.length > 0
        const canClose = item.state === 'COMPLETED' || item.state === 'FAILED'
        const children = [
          React.createElement('div', { key: 'title', className: 'handoff-continue-title' }, title),
          React.createElement('div', { key: 'status', className: 'handoff-continue-status' }, status),
        ]
        if (error !== undefined) {
          children.push(React.createElement('div', { key: 'error', className: 'handoff-continue-error' }, error))
        }
        if (openError !== undefined) {
          children.push(React.createElement('div', { key: 'open-error', className: 'handoff-continue-error', role: 'alert' }, openError))
        }
        if (canOpen || canClose) {
          const actions = []
          if (canOpen) {
            actions.push(React.createElement('button', {
              key: 'open',
              type: 'button',
              className: 'handoff-continue-button',
              'data-primary': 'true',
              'data-action': 'open',
              onClick: () => openTarget(item),
            }, t('open')))
          }
          if (canClose) {
            actions.push(React.createElement('button', {
              key: 'close',
              type: 'button',
              className: 'handoff-continue-button',
              'data-action': 'close',
              onClick: () => remove(item.sourceSessionId),
            }, t('close')))
          }
          children.push(React.createElement('div', { key: 'actions', className: 'handoff-continue-actions' }, actions))
        }
        return React.createElement('div', {
          key: item.sourceSessionId,
          className: 'handoff-continue-card',
          role: item.state === 'FAILED' ? 'alert' : 'status',
          'aria-live': item.state === 'FAILED' ? 'assertive' : 'polite',
        }, children)
      }

      function Overlay(props) {
        const revision = React.useSyncExternalStore(subscribe, getVersion, getVersion)
        void revision
        const items = [...entries.values()]
        if (items.length === 0) return null
        const t = typeof props?.t === 'function' ? props.t : translate
        return React.createElement('div', null,
          React.createElement('style', { key: 'style' }, STYLE),
          React.createElement('div', {
            key: 'stack',
            className: 'handoff-continue-stack',
            'aria-label': t('regionLabel'),
          }, items.map(item => renderCard(item, t))),
        )
      }

      ctx.effect(() => {
        const stop = ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== 'handoff-continue' || result?.kind !== 'success') return
          track(sessionId)
        })
        return () => {
          if (typeof stop === 'function') stop()
          for (const item of entries.values()) cancel(item)
          entries.clear()
          listeners.clear()
        }
      })

      if (slots && typeof slots.inject === 'function') {
        slots.inject('shell.overlay', () => slots.register({
          name: 'shell.overlay',
          id: 'handoff-continue',
          order: 50,
          locale: NS,
        }, Overlay))
      }
    }

    const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']
    return { apply, inject }
  },
})

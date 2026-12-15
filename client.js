window.__ModuleLoader__.load({
  id: 'handoff-continue',
  factory() {
    const POLL_INTERVAL_MS = 400

    function apply(ctx) {
      const sessions = ctx.sessions ?? ctx.get('sessions')
      const uiWorkspace = ctx.uiWorkspace ?? ctx.get('uiWorkspace')
      const entries = new Map()
      let disposed = false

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

      function track(sourceSessionId) {
        remove(sourceSessionId)
        const item = {
          sourceSessionId,
          newSessionId: undefined,
          autoChecked: false,
          timer: undefined,
          fetch: undefined,
        }
        entries.set(sourceSessionId, item)
        void poll(item)
      }

      ctx.effect(() => {
        const stop = ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== 'handoff-continue' || result?.kind !== 'success') return
          track(sessionId)
        })
        return () => {
          disposed = true
          if (typeof stop === 'function') stop()
          for (const item of entries.values()) cancel(item)
          entries.clear()
        }
      })
    }

    const inject = ['sessions', 'uiWorkspace']
    return { apply, inject }
  },
})

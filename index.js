import { randomUUID } from 'node:crypto'
import { formatGeneratedAt, generateHandoff, selectionFor } from './generate.js'
import { removeDocument, saveDocument } from './document.js'

export const name = 'handoff-continue'
export const inject = [
  'commands',
  'sessionController',
  'agents',
  'sessionTitle',
  'workspaceRegistry',
  'llm',
  'webServer',
]

const API_PREFIX = '/handoff-continue/api'

function errorText(error, fallback = '发生了未知错误') {
  return error instanceof Error && error.message ? error.message : fallback
}

function displayError(error, fallback = '交接失败') {
  return `${fallback}：${errorText(error)}`
}

function isTrustedRequest(request) {
  try {
    const host = request.headers && request.headers.host
    if (typeof host !== 'string' || host === '') return false
    const hostUrl = new URL('http://' + host)
    if (request.headers['sec-fetch-site'] === 'cross-site') return false
    const origin = request.headers.origin
    if (origin === undefined) return true
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function writeJson(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

/**
 * Continue a source Session in a fresh Session using a generated Markdown handoff.
 * @param {object} ctx
 */
export function apply(ctx) {
  const active = new Map()
  const latest = new Map()
  const lifetime = new AbortController()

  function warn(message, error) {
    ctx.logger?.warn?.(`${message}：${errorText(error)}`)
  }

  function stopCapture(transaction) {
    const dispose = transaction.stopCapture
    transaction.stopCapture = undefined
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch (error) {
      warn('释放补充消息监听失败', error)
    }
  }

  function stopAllCapture() {
    for (const transaction of active.values()) stopCapture(transaction)
  }

  function markFailed(transaction, error) {
    if (transaction.state === 'FAILED') return
    transaction.failedState = transaction.state
    transaction.error = errorText(error)
    transaction.state = 'FAILED'
  }

  function snapshotOf(transaction) {
    const value = {
      handoffId: transaction.id,
      sourceSessionId: transaction.sourceSessionId,
      state: transaction.state,
    }
    if (transaction.newSessionId !== undefined) value.newSessionId = transaction.newSessionId
    if (transaction.failedState !== undefined) value.failedState = transaction.failedState
    if (transaction.error !== undefined) value.error = transaction.error
    return value
  }

  function collectText(message) {
    if (!message || message.source?.kind !== 'user') return undefined
    if (typeof message.id !== 'string' || message.id.length === 0) return undefined
    const content = Array.isArray(message.content) ? message.content : []
    const parts = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
      .map(block => ({ type: 'text', text: block.text }))
    if (!parts.some(block => block.text.trim().length > 0)) return undefined
    return { id: message.id, content: parts }
  }

  function captureSupplements(agent, transaction) {
    const captured = []
    const seen = new Set()
    const remember = (message) => {
      if (typeof message?.id !== 'string' || message.id.length === 0 || seen.has(message.id)) return
      seen.add(message.id)
      const supplement = collectText(message)
      if (supplement !== undefined) captured.push(supplement)
    }

    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) remember(message)
    const dispose = ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
      if (owner !== agent) return
      remember(message)
    })
    transaction.captured = captured
    transaction.stopCapture = dispose
  }

  function takeSnapshot(agent) {
    const selection = selectionFor(agent)
    const title = ctx.sessionTitle.get(agent.session)?.title
    const workspace = ctx.workspaceRegistry.list()
      .find(candidate => Array.isArray(candidate.sessionIds) && candidate.sessionIds.includes(agent.id))
    const header = agent.session.header ?? {}
    const cwd = typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : workspace?.path
    return {
      sourceTitle: typeof title === 'string' && title.length > 0 ? title : undefined,
      workspaceId: workspace?.id,
      cwd,
      agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : undefined,
      selection,
      generatedAt: formatGeneratedAt(),
    }
  }

  async function generateAndSave(agent, transaction, focus, agentSignal) {
    const signal = AbortSignal.any([agentSignal, lifetime.signal])
    const result = await generateHandoff({
      ctx,
      agent,
      metadata: transaction.metadata,
      focus,
      signal,
    })
    signal.throwIfAborted()
    const document = await saveDocument(result.markdown)
    transaction.document = document
    transaction.state = 'FILE_READY'
  }

  async function recordHandoff(target, handoff) {
    const { session } = target
    const startSeq = session.seq
    let recordedTurn
    const stop = target.ctx.on('agent/pre-step', ({ messages, turn, step, signal }, next) => {
      if (!messages.some(message => message.id === handoff.id)) return next()
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()

      // A completed turn keeps the session in the sidebar. As with imported history,
      // the first real request replaces this empty system prompt before using the handoff.
      const position = { turn, step }
      session.append([
        ['step/start', position],
        ['system/message', {
          ...position,
          message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
        }, { surfaceOp: 'append' }],
        ['user/message', handoff, { surfaceOp: 'append' }],
        ['step/end', position],
      ])
      recordedTurn = turn
      return { kind: 'enter', messages: [] }
    }, { prepend: true })

    try {
      target.steer(handoff)
      await target.whenIdle()
      if (!session.snapshotEvents(startSeq).some(event => event.type === 'turn/end'
        && event.data.turn === recordedTurn && event.data.reason.kind === 'completed')) {
        throw new Error('目标会话未能保存交接正文')
      }
    } finally {
      stop()
    }
  }

  async function deliver(transaction) {
    const metadata = transaction.metadata
    const newSessionId = `session-${randomUUID()}`
    const request = { sessionId: newSessionId }
    if (metadata.workspaceId !== undefined) request.workspaceId = metadata.workspaceId
    else if (metadata.cwd !== undefined) request.cwd = metadata.cwd
    if (metadata.agentPreset !== undefined) request.agentPreset = metadata.agentPreset

    const created = await ctx.sessionController.create(request)
    if (created.sessionId === transaction.sourceSessionId) {
      throw new Error('新会话标识与源会话相同')
    }
    transaction.newSessionId = created.sessionId
    transaction.state = 'NEW_SESSION_CREATED'

    const target = ctx.agents.get(created.sessionId)
    if (target === undefined) throw new Error('新会话还没有可用的 Agent')
    if (metadata.sourceTitle !== undefined) {
      ctx.sessionTitle.rename(target.session, metadata.sourceTitle)
    }
    target.model.select(transaction.selection)

    lifetime.signal.throwIfAborted()
    const contents = [
      [{ type: 'text', text: transaction.document.markdown }],
      ...transaction.captured.map(supplement => supplement.content),
    ]
    const messages = contents.map(content => ({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content,
    }))
    if (messages.length === 1) {
      await recordHandoff(target, messages[0])
    } else {
      // DSH takes all next-step messages together when the last submission wakes the Agent.
      const lastMessage = messages.pop()
      target.inbox.splice('next-step', Infinity, 0, messages)
      target.steer(lastMessage)
    }
    transaction.state = 'NEW_SESSION_INITIALIZED'
  }

  async function finish(agent, transaction, generation) {
    try {
      await generation
      lifetime.signal.throwIfAborted()
      await ctx.workspaceRegistry.archiveSession(agent.id, { stopActivity: true })
      stopCapture(transaction)
      lifetime.signal.throwIfAborted()
      transaction.state = 'SOURCE_ARCHIVED'

      await deliver(transaction)
      lifetime.signal.throwIfAborted()
      if (transaction.document !== undefined) {
        try {
          await removeDocument(transaction.document)
        } catch (error) {
          warn('清理临时交接文件失败', error)
        }
      }
      transaction.state = 'COMPLETED'
    } catch (error) {
      markFailed(transaction, error)
      stopCapture(transaction)
    } finally {
      stopCapture(transaction)
      if (active.get(agent.id) === transaction) active.delete(agent.id)
    }
  }

  function start(agent, rawInput) {
    if (active.has(agent.id)) {
      return { ok: false, message: '这个会话已有交接正在进行，请等待当前交接结束。' }
    }

    let metadata
    try {
      metadata = takeSnapshot(agent)
    } catch (error) {
      return { ok: false, message: displayError(error, '无法读取会话信息') }
    }

    const transaction = {
      id: randomUUID(),
      sourceSessionId: agent.id,
      state: 'GENERATING',
      metadata,
      selection: metadata.selection,
      captured: [],
      stopCapture: undefined,
      document: undefined,
      newSessionId: undefined,
      failedState: undefined,
      error: undefined,
    }
    active.set(agent.id, transaction)

    let generation
    try {
      generation = agent.runMaintenance((agentSignal) => {
        captureSupplements(agent, transaction)
        return generateAndSave(agent, transaction, typeof rawInput === 'string' ? rawInput.trim() : '', agentSignal)
      })
    } catch (error) {
      active.delete(agent.id)
      stopCapture(transaction)
      return { ok: false, message: displayError(error, '当前会话正在执行任务，暂时无法开始交接') }
    }

    latest.set(agent.id, transaction)
    void finish(agent, transaction, generation)
    return { ok: true, id: transaction.id }
  }

  ctx.effect(() => ctx.commands.register({
    name: 'handoff-continue',
    description: '生成交接并在新的同工作区 Session 中继续',
    input: { hint: '[下一会话的重点]' },
    handler: ({ agent, rawInput }) => {
      const started = start(agent, rawInput)
      if (!started.ok) return { kind: 'error', text: started.message }
      return { kind: 'success', text: `已开始交接：${started.id}` }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (request, response) => {
      if (!isTrustedRequest(request)) {
        writeJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (request.method !== 'GET') {
        writeJson(response, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      let url
      try {
        url = new URL(request.url || '/', 'http://dsh.internal')
      } catch {
        writeJson(response, 400, { ok: false, error: { code: 'bad-request', message: 'invalid request URL' } })
        return
      }
      let pathname = url.pathname
      if (pathname.startsWith(API_PREFIX)) pathname = pathname.slice(API_PREFIX.length)
      if (pathname !== '/state') {
        writeJson(response, 404, { ok: false, error: { code: 'not-found', message: 'unknown method' } })
        return
      }
      const sessionId = url.searchParams.get('sessionId')
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        writeJson(response, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
        return
      }
      const transaction = latest.get(sessionId)
      if (transaction === undefined) {
        writeJson(response, 404, { ok: false, error: { code: 'not-found', message: 'no handoff transaction' } })
        return
      }
      writeJson(response, 200, { ok: true, value: snapshotOf(transaction) })
    },
  }))

  ctx.effect(() => () => {
    lifetime.abort()
    stopAllCapture()
    active.clear()
    latest.clear()
  })
}

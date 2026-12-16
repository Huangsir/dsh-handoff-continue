import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { defaultBaseDir } from '../document.js'

const SOURCE_ID = 'session-source'
const TITLE = '实现交接流程'
const SELECTION = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }
const BASE_MESSAGES = [
  { role: 'system', content: [{ type: 'text', text: '系统提示' }] },
  { role: 'user', content: [{ type: 'text', text: '继续实现' }] },
]

const MARKDOWN = `# Session Handoff
- Task goal: deliver the host implementation
`

function chunksFor(markdown, { finish = { kind: 'stop' } } = {}) {
  return [
    { type: 'text-delta', index: 0, text: markdown },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: markdown },
    },
    { type: 'finish', reason: finish },
  ]
}

function fixedStream(chunks) {
  return async function* stream() {
    for (const chunk of chunks) yield chunk
  }
}

function deferredStream() {
  let release
  let started
  const gate = new Promise(resolve => { release = resolve })
  const startedPromise = new Promise(resolve => { started = resolve })
  return {
    start() { started() },
    release(chunks) { release(chunks) },
    started: startedPromise,
    async *stream() {
      started()
      const items = await gate
      for (const item of items) yield item
    },
  }
}

function textMessage(id, text, source = 'user') {
  return {
    id,
    role: 'user',
    source: { kind: source },
    content: [{ type: 'text', text }],
  }
}

async function waitFor(check, message, timeoutMs = 1500) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${message}`)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

async function listHandoffFiles(baseDir) {
  let directories
  try {
    directories = await readdir(baseDir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  const paths = []
  for (const entry of directories) {
    if (!entry.isDirectory()) continue
    try {
      const files = await readdir(join(baseDir, entry.name))
      if (files.includes('HANDOFF.md')) paths.push(join(baseDir, entry.name, 'HANDOFF.md'))
    } catch {
      // removed between readdir calls
    }
  }
  return paths
}

async function makeHarness(t, config = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), 'handoff-continuation-'))
  const previousTmp = process.env.TMPDIR
  process.env.TMPDIR = tempDir
  const calls = []
  const created = []
  const turns = []
  const archived = []
  const modelSelections = []
  const titleRenames = []
  const agents = new Map()
  const inboxListeners = new Set()
  const effects = []
  const state = {
    command: undefined,
    route: undefined,
    streamOptions: undefined,
    failedArchive: config.archiveError,
    archivedAtFileCount: undefined,
  }

  function makeTargetAgent(id, request) {
    const history = []
    const events = []
    const nextStep = []
    const preStep = new Set()
    let activity = Promise.resolve()
    let turn = 0
    const target = {
      id,
      status: 'idle',
      options: {},
      session: {
        id,
        header: {
          cwd: request.cwd ?? (request.workspaceId ? '/repo' : undefined),
          agentPreset: request.agentPreset,
        },
        history,
        events,
        get seq() { return events.length },
        snapshotEvents(from) { return events.slice(from) },
        append(inputs) {
          for (const [type, data, intent] of inputs) {
            events.push({ type, data, ...intent })
            if (type === 'user/message') history.push(data)
          }
        },
        deriveMessages() { return history.slice() },
      },
      ctx: {
        on(event, listener) {
          assert.equal(event, 'agent/pre-step')
          preStep.add(listener)
          return () => preStep.delete(listener)
        },
      },
      model: {
        current() { return SELECTION },
        select(selection) {
          modelSelections.push(selection)
          calls.push('model')
        },
      },
      inbox: {
        nextStep,
        splice(queue, start, deleteCount, messages) {
          assert.equal(queue, 'next-step')
          calls.push('prepare messages')
          return nextStep.splice(start, deleteCount, ...messages)
        },
      },
      steer(message) {
        calls.push('start turn')
        if (config.deliveryError) throw config.deliveryError
        // The DSH loop takes every next-step message when it opens the first step.
        nextStep.push(message)
        target.status = 'running'
        const currentTurn = ++turn
        target.session.append([['turn/start', { turn: currentTurn }]])
        const messages = nextStep.splice(0)
        activity = (async () => {
          const admit = () => ({ kind: 'enter', messages })
          const listener = [...preStep][0]
          const decision = listener === undefined ? admit() : await listener({
            messages, turn: currentTurn, step: 1, signal: new AbortController().signal,
          }, admit)
          if (decision.messages.length > 0) {
            history.push(...decision.messages)
            turns.push({ sessionId: id, messages: history.slice() })
          }
          target.session.append([['turn/end', { turn: currentTurn, reason: { kind: 'completed' } }]])
          target.status = 'idle'
        })()
      },
      whenIdle() { return activity },
    }
    return target
  }

  const sourceInbox = {
    nextTurn: (config.inboxNextTurn ?? []).slice(),
    nextStep: (config.inboxNextStep ?? []).slice(),
  }
  const sourceSession = {
    id: SOURCE_ID,
    header: { cwd: config.cwd ?? '/repo', agentPreset: config.agentPreset ?? 'plan' },
    deriveMessages() {
      return BASE_MESSAGES.slice()
    },
    requestHeader() { return { config: SELECTION, tools: [{ name: 'read', parameters: { type: 'object' } }] } },
    toolHistory() {
      calls.push('toolHistory')
      return { tools: [{ name: 'read', parameters: { type: 'object' } }], updates: [] }
    },
  }
  let maintenanceActive = false
  const source = {
    id: SOURCE_ID,
    status: 'idle',
    options: {},
    session: sourceSession,
    inbox: sourceInbox,
    model: {
      current() { return config.sourceSelection ?? { ...SELECTION } },
      select() { throw new Error('source model must not be changed') },
    },
    runMaintenance(job) {
      if (config.busy === true || maintenanceActive) throw new Error('agent is busy')
      maintenanceActive = true
      calls.push('maintenance')
      const controller = new AbortController()
      state.maintenanceSignal = controller.signal
      let promise
      try {
        promise = Promise.resolve(job(controller.signal))
      } catch (error) {
        maintenanceActive = false
        throw error
      }
      return promise.finally(() => { maintenanceActive = false })
    },
  }

  const ctx = {
    logger: { warn() {}, info() {} },
    commands: {
      register(definition) {
        if (state.command) throw new Error('duplicate command')
        state.command = definition
        return () => { if (state.command === definition) state.command = undefined }
      },
    },
    sessionController: {
      async create(request) {
        calls.push('create')
        created.push({ ...request })
        if (config.createError) throw config.createError
        const target = makeTargetAgent(request.sessionId, request)
        agents.set(request.sessionId, target)
        return { sessionId: request.sessionId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
      },
    },
    agents: {
      get(id) { return agents.get(id) },
    },
    sessionTitle: {
      get(session) {
        if (session !== sourceSession) return undefined
        return config.title === null ? undefined : { title: config.title ?? TITLE, source: { kind: 'user' } }
      },
      rename(session, title) {
        calls.push('title')
        titleRenames.push({ session, title })
        return { title, seq: 1, source: { kind: 'user' } }
      },
    },
    workspaceRegistry: {
      list() {
        if (config.workspaces !== undefined) return config.workspaces
        return config.noWorkspace
          ? []
          : [{ id: 'workspace-1', path: '/repo', title: 'repo', sessionIds: [SOURCE_ID] }]
      },
      async archiveSession(sessionId, options) {
        calls.push('archive')
        archived.push({ sessionId, options })
        if (config.onArchive) await config.onArchive()
        if (state.failedArchive) throw state.failedArchive
      },
    },
    llm: {
      stream(options) {
        calls.push('llm')
        state.streamOptions = options
        if (config.stream) return config.stream(options)
        return fixedStream(chunksFor(config.markdown ?? MARKDOWN))(options)
      },
    },
    webServer: {
      register(route) {
        state.route = route
        return () => { if (state.route === route) state.route = undefined }
      },
    },
    on(event, listener) {
      const record = { event, listener }
      if (event === 'agent/inbox/inserted') inboxListeners.add(record)
      return () => { inboxListeners.delete(record) }
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }

  let unloaded = false
  function unload() {
    if (unloaded) return
    unloaded = true
    for (const dispose of effects.splice(0).reverse()) dispose()
    for (const record of [...inboxListeners]) {
      inboxListeners.delete(record)
      // In the real runtime disposing a plugin scope removes these listeners too.
    }
  }

  const harness = {
    tempDir,
    ctx,
    source,
    state,
    calls,
    created,
    turns,
    archived,
    modelSelections,
    titleRenames,
    inboxListeners,
    get command() { return state.command },
    get route() { return state.route },
    invoke(input = '') {
      const commandSignal = new AbortController()
      const result = state.command.handler({ agent: source, rawInput: input, signal: commandSignal.signal, attachments: [] })
      return { result, commandSignal }
    },
    emitInbox(message, agent = source) {
      for (const record of [...inboxListeners]) record.listener({ agent, message })
    },
    async readState(sessionId) {
      assert.ok(state.route, 'route should be registered')
      const url = new URL('http://localhost/handoff-continue/api/state')
      if (sessionId !== undefined) url.searchParams.set('sessionId', sessionId)
      const request = { method: 'GET', url: url.href, headers: { host: 'localhost', origin: 'http://localhost' } }
      let status
      let body
      const response = {
        writeHead(code) { status = code },
        end(text) { body = text === undefined ? undefined : JSON.parse(text) },
      }
      await state.route.handler(request, response)
      return { status, body }
    },
    async waitForState(sessionId, predicate, message = 'state') {
      return waitFor(async () => {
        const response = await harness.readState(sessionId)
        if (response.status === 200 && predicate(response.body.value)) return response.body.value
        return undefined
      }, message)
    },
    async handoffFiles() { return listHandoffFiles(defaultBaseDir()) },
    unload,
    setBusy(value) { config.busy = value },
  }

  apply(ctx, {})
  t.after(async () => {
    unload()
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    await rm(tempDir, { recursive: true, force: true })
    if (maintenanceActive) {
      // A test should let its maintenance task settle. This keeps leaked listeners visible.
    }
  })
  return harness
}

test('注册 handoff-continue 命令和状态路由', async (t) => {
  const harness = await makeHarness(t)
  assert.equal(harness.command.name, 'handoff-continue')
  assert.equal(harness.command.input.hint, '[下一会话的重点]')
  assert.equal(harness.route.kind, 'prefix')
  assert.equal(harness.route.path, '/handoff-continue/api')
})

test('正常交接按生成、归档、新建、配置标题和模型、投递正文的顺序完成', async (t) => {
  const harness = await makeHarness(t, {
    onArchive: async () => {
      const files = await harness.handoffFiles()
      harness.state.archivedAtFileCount = files.length
      if (files.length !== 1) throw new Error(`expected one handoff file at archive, saw ${files.length}`)
    },
  })
  harness.source.inbox.nextTurn.push(textMessage('pre-1', '补充：注意旧日志'))
  const { result, commandSignal } = harness.invoke('先修客户端测试')
  commandSignal.abort()
  assert.equal(result.kind, 'success')
  const handoffId = result.text.split('：').at(-1)
  assert.match(handoffId, /^[0-9a-f-]{36}$/)

  const final = await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'completed handoff')
  assert.equal(final.state, 'COMPLETED')
  assert.notEqual(final.newSessionId, SOURCE_ID)
  assert.equal(final.handoffId, handoffId)
  assert.equal(final.failedState, undefined)

  assert.deepEqual(harness.calls, ['maintenance', 'llm', 'archive', 'create', 'title', 'model', 'prepare messages', 'start turn'])
  assert.equal(harness.state.archivedAtFileCount, 1)
  assert.deepEqual(harness.archived, [{ sessionId: SOURCE_ID, options: { stopActivity: true } }])

  assert.equal(harness.created.length, 1)
  assert.equal(harness.created[0].sessionId, final.newSessionId)
  assert.equal(harness.created[0].workspaceId, 'workspace-1')
  assert.equal(harness.created[0].cwd, undefined)
  assert.equal(harness.created[0].agentPreset, 'plan')

  assert.deepEqual(harness.modelSelections, [SELECTION])
  assert.equal(harness.titleRenames.length, 1)
  assert.equal(harness.titleRenames[0].title, TITLE)
  assert.equal(harness.titleRenames[0].session.id, final.newSessionId)

  assert.equal(harness.turns.length, 1)
  assert.equal(harness.turns[0].sessionId, final.newSessionId)
  const [handoff, supplement] = harness.turns[0].messages
  assert.deepEqual(handoff.content, [{ type: 'text', text: MARKDOWN }])
  assert.deepEqual(supplement.content, [{ type: 'text', text: '补充：注意旧日志' }])
  for (const message of [handoff, supplement]) {
    assert.equal(message.role, 'user')
    assert.deepEqual(message.source, { kind: 'user' })
    assert.match(message.id, /^[0-9a-f-]{36}$/)
  }
  assert.notEqual(handoff.id, supplement.id)

  const target = harness.ctx.agents.get(final.newSessionId)
  assert.equal(target.session.history.length, 2, 'target only receives the handoff and its supplement')
  assert.deepEqual(harness.source.session.deriveMessages(), BASE_MESSAGES)

  assert.equal(harness.source.id, SOURCE_ID)
  assert.equal(BASE_MESSAGES.length, 2, 'source history is not copied into the target')
  assert.deepEqual(await harness.handoffFiles(), [])
  assert.equal(harness.inboxListeners.size, 0, 'supplement listener is released after archive')
})

test('生成请求不提供工具，也不在源会话追加模型消息', async (t) => {
  const harness = await makeHarness(t)
  harness.invoke('先修客户端测试')
  await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'completed request')
  const options = harness.state.streamOptions
  assert.equal('tools' in options, false)
  assert.equal(Object.hasOwn(options, 'toolHistory'), false)
  assert.equal(harness.calls.includes('toolHistory'), false)
  assert.equal(options.sessionId, SOURCE_ID)
  assert.equal(options.provider, SELECTION.provider)
  assert.equal(options.model, SELECTION.model)
  assert.equal(options.reasoningEffort, SELECTION.reasoningEffort)
  assert.equal(options.messages.length, BASE_MESSAGES.length + 1)
  assert.match(options.messages.at(-1).content[0].text, /用户指定的下一会话重点：先修客户端测试/)
  assert.equal(options.messages.at(-1).role, 'user')
  assert.notEqual(options.messages.at(-1), BASE_MESSAGES.at(-1))
})

test('源会话忙碌时沿用辅助任务忙时语义，不创建事务，也不归档或新建', async (t) => {
  const harness = await makeHarness(t, { busy: true })
  const { result } = harness.invoke('忙碌时不应开始')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /正在执行|占用/)
  assert.deepEqual(harness.calls, [])
  const response = await harness.readState(SOURCE_ID)
  assert.equal(response.status, 404)
})

test('同一源会话已有交接进行中时拒绝第二次执行', async (t) => {
  const deferred = deferredStream()
  const harness = await makeHarness(t, { stream: () => deferred.stream() })
  const first = harness.invoke('第一次')
  assert.equal(first.result.kind, 'success')
  const firstId = first.result.text.split('：').at(-1)
  const second = harness.invoke('第二次')
  assert.equal(second.result.kind, 'error')
  assert.match(second.result.text, /正在进行/)
  deferred.release(chunksFor(MARKDOWN))
  await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'first handoff')
  assert.equal(harness.turns.length, 0)
  const latest = await harness.readState(SOURCE_ID)
  assert.equal(latest.body.value.handoffId, firstId)
})

test('生成失败时不归档、不新建、保留失败阶段且不自动重试', async (t) => {
  const harness = await makeHarness(t, { stream: () => fixedStream([{ type: 'finish', reason: { kind: 'max-tokens' } }])() })
  harness.invoke('')
  const failed = await harness.waitForState(SOURCE_ID, value => value.state === 'FAILED', 'failed generation')
  assert.equal(failed.failedState, 'GENERATING')
  assert.match(failed.error, /输出上限|生成/)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(harness.calls.filter(call => call === 'llm').length, 1)
  assert.equal(harness.archived.length, 0)
  assert.equal(harness.created.length, 0)
  assert.equal(harness.turns.length, 0)
  assert.deepEqual(await harness.handoffFiles(), [])
  assert.equal(harness.inboxListeners.size, 0)
})

test('模型没有输出文字时不落盘也不归档', async (t) => {
  const harness = await makeHarness(t, {
    markdown: '',
  })
  harness.invoke('')
  const failed = await harness.waitForState(SOURCE_ID, value => value.state === 'FAILED', 'empty content')
  assert.equal(failed.failedState, 'GENERATING')
  assert.match(failed.error, /模型没有输出交接内容/)
  assert.equal(harness.archived.length, 0)
  assert.equal(harness.created.length, 0)
  assert.deepEqual(await harness.handoffFiles(), [])
})

test('归档失败后保留已生成文件、停在失败阶段、不创建目标会话', async (t) => {
  const harness = await makeHarness(t, { archiveError: new Error('归档写入失败') })
  harness.invoke('')
  const failed = await harness.waitForState(SOURCE_ID, value => value.state === 'FAILED', 'archive failure')
  assert.equal(failed.failedState, 'FILE_READY')
  assert.match(failed.error, /归档写入失败/)
  assert.equal(harness.created.length, 0)
  assert.equal(harness.turns.length, 0)
  assert.equal(harness.calls.filter(call => call === 'llm').length, 1)
  const files = await harness.handoffFiles()
  assert.equal(files.length, 1, 'failed handoffs leave the handwritten document for inspection')
  const content = await readFile(files[0], 'utf8')
  assert.equal(content, MARKDOWN)
  assert.equal(harness.inboxListeners.size, 0)
})

test('归档后新建失败时保留文件和新阶段，不重试也不再次归档', async (t) => {
  const harness = await makeHarness(t, { createError: new Error('创建会话失败') })
  harness.invoke('')
  const failed = await harness.waitForState(SOURCE_ID, value => value.state === 'FAILED', 'create failure')
  assert.equal(failed.failedState, 'SOURCE_ARCHIVED')
  assert.equal(failed.newSessionId, undefined)
  assert.match(failed.error, /创建会话失败/)
  assert.equal(harness.archived.length, 1)
  assert.equal(harness.created.length, 1)
  assert.equal(harness.turns.length, 0)
  assert.equal(harness.calls.filter(call => call === 'llm').length, 1)
  assert.equal((await harness.handoffFiles()).length, 1)
})

test('投递失败时保留新会话标识，供界面手动打开', async (t) => {
  const harness = await makeHarness(t, { deliveryError: new Error('目标会话拒绝了消息') })
  harness.invoke('')
  const failed = await harness.waitForState(SOURCE_ID, value => value.state === 'FAILED', 'prompt failure')
  assert.equal(failed.failedState, 'NEW_SESSION_CREATED')
  assert.ok(failed.newSessionId)
  assert.match(failed.error, /拒绝了消息/)
  assert.equal(harness.turns.length, 0)
})

test('无补充消息时正文已写入会话，等用户再发消息才调用模型', async (t) => {
  const harness = await makeHarness(t, { title: null })
  harness.invoke('')
  const completed = await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'idle handoff')
  const target = harness.ctx.agents.get(completed.newSessionId)
  assert.equal(harness.titleRenames.length, 0)
  assert.equal(target.status, 'idle')
  assert.equal(harness.turns.length, 0)
  assert.deepEqual(target.session.history.map(message => message.content), [[{ type: 'text', text: MARKDOWN }]])
  assert.deepEqual(target.session.events.map(event => event.type), [
    'turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end',
  ])
  assert.deepEqual(target.session.events[2].data.message.content, [])
  assert.equal(target.session.events.at(-1).data.reason.kind, 'completed')

  const followup = textMessage('followup', '请先看测试')
  target.steer(followup)
  await target.whenIdle()
  assert.equal(harness.turns.length, 1)
  assert.deepEqual(harness.turns[0].messages.map(message => message.content), [
    [{ type: 'text', text: MARKDOWN }],
    followup.content,
  ])
  assert.equal(harness.calls.includes('title'), false)
})

test('按队列顺序收集用户文字、按消息 ID 去重，并原样交给目标会话首轮', async (t) => {
  const deferred = deferredStream()
  const harness = await makeHarness(t, {
    stream: () => deferred.stream(),
    inboxNextStep: [textMessage('s-1', '下一步先修这里')],
    inboxNextTurn: [
      textMessage('t-1', '排队：检查日志'),
      { ...textMessage('t-runtime', '运行时上下文'), source: { kind: 'runtime-context' } },
    ],
  })
  harness.invoke('')
  await deferred.started

  const inserted = {
    id: 'u-1',
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: '  新消息里的正文  ' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'x.png' },
    ],
  }
  harness.emitInbox(inserted)
  harness.emitInbox(inserted)
  harness.emitInbox({ ...inserted, id: 'u-2', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }] })
  // An agent scoped event for a different agent must be ignored.
  const otherAgent = { id: 'session-other', inbox: { nextTurn: [], nextStep: [] } }
  for (const record of [...harness.inboxListeners]) record.listener({ agent: otherAgent, message: textMessage('other-1', '别的会话') })

  deferred.release(chunksFor(MARKDOWN))
  await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'supplement forwarding')
  assert.equal(harness.turns.length, 1)
  assert.deepEqual(harness.turns[0].messages.map(message => message.content), [
    [{ type: 'text', text: MARKDOWN }],
    [{ type: 'text', text: '下一步先修这里' }],
    [{ type: 'text', text: '排队：检查日志' }],
    [{ type: 'text', text: '  新消息里的正文  ' }],
  ])
  assert.equal(harness.inboxListeners.size, 0)
})

test('卸载插件时中止进行中的辅助请求，不归档也不新建', async (t) => {
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  const harness = await makeHarness(t, {
    stream(options) {
      return (async function* () {
        started()
        await new Promise((resolve, reject) => {
          if (options.signal.aborted) return reject(options.signal.reason)
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        })
      })()
    },
  })
  harness.invoke('')
  await startedPromise
  harness.unload()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(harness.archived.length, 0)
  assert.equal(harness.created.length, 0)
  assert.equal(harness.command, undefined)
  assert.equal(harness.route, undefined)
})

test('状态路由只读、同源校验，且不返回交接正文或标题', async (t) => {
  const harness = await makeHarness(t)
  harness.invoke('')
  await harness.waitForState(SOURCE_ID, value => value.state === 'COMPLETED', 'completed for route')
  const response = await harness.readState(SOURCE_ID)
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.value.sourceSessionId, SOURCE_ID)
  assert.equal(response.body.value.state, 'COMPLETED')
  const serialized = JSON.stringify(response.body)
  assert.equal(serialized.includes(MARKDOWN), false)
  assert.equal(serialized.includes(TITLE), false)
  const missing = await harness.readState('session-unknown')
  assert.equal(missing.status, 404)
  const invalid = await harness.readState(undefined)
  assert.equal(invalid.status, 400)

  let status
  let body
  const request = { method: 'GET', url: '/handoff-continue/api/state?sessionId=' + SOURCE_ID, headers: { host: 'localhost', origin: 'http://evil.example' } }
  await harness.route.handler(request, {
    writeHead(code) { status = code },
    end(text) { body = JSON.parse(text) },
  })
  assert.equal(status, 403)
  assert.equal(body.ok, false)

  status = undefined
  body = undefined
  await harness.route.handler({ method: 'POST', url: '/handoff-continue/api/state?sessionId=' + SOURCE_ID, headers: { host: 'localhost' } }, {
    writeHead(code) { status = code },
    end(text) { body = JSON.parse(text) },
  })
  assert.equal(status, 405)
  assert.equal(body.ok, false)
})

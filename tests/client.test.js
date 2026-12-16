import test from 'node:test'
import assert from 'node:assert/strict'

let definition
const previousWindow = globalThis.window
globalThis.window = {
  __ModuleLoader__: {
    load(value) {
      definition = value
    },
  },
}
await import('../client.js?client-test')
if (previousWindow === undefined) {
  delete globalThis.window
} else {
  globalThis.window = previousWindow
}

const SOURCE = 'session-a'
const TARGET = 'session-b'
const OTHER = 'session-c'
const STARTED = '已开始交接：4e68276d-e323-4bd2-b577-8be314bfc52a'

const react = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
  useState(initial) {
    return [initial, () => {}]
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot()
  },
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

function hostState(state, extra = {}) {
  return jsonResponse({
    ok: true,
    value: {
      handoffId: 'handoff-1',
      sourceSessionId: SOURCE,
      state,
      ...extra,
    },
  })
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeout = 2500) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await delay(10)
  }
  throw new Error(`等待超时：${label}`)
}

function createHarness(t, options = {}) {
  const state = {
    byId: options.byId ?? {
      [SOURCE]: { retainedBy: { mainView: 1 } },
    },
  }
  const fetchCalls = []
  const openCalls = []
  const errors = []
  const events = new Map()
  const effectCleanups = []
  const eventDisposers = []
  const slotEntries = new Map()

  const previousFetch = globalThis.fetch
  const previousError = console.error
  globalThis.fetch = (url, init = {}) => {
    const call = { url, init, signal: init.signal, index: fetchCalls.length }
    fetchCalls.push(call)
    const result = options.fetch?.(call)
    return result === undefined ? new Promise(() => {}) : Promise.resolve(result)
  }
  console.error = (...args) => {
    errors.push(args.map(String).join(' '))
  }

  function setMainView(sessionId) {
    for (const entry of Object.values(state.byId)) {
      if (entry.retainedBy) entry.retainedBy.mainView = 0
    }
    if (sessionId === undefined) return
    state.byId[sessionId] ??= {}
    state.byId[sessionId].retainedBy = {
      ...state.byId[sessionId].retainedBy,
      mainView: 1,
    }
  }

  const sessions = {
    list: {
      getSnapshot() {
        return { byId: state.byId }
      },
    },
  }
  const uiWorkspace = {
    openSession(sessionId) {
      openCalls.push(sessionId)
      if (options.openSession) options.openSession(sessionId)
      else setMainView(sessionId)
    },
  }

  const slots = {
    inject(_name, register) {
      const stop = register()
      effectCleanups.push(stop)
      return stop
    },
    register(options, component) {
      slotEntries.set(options.name, { options, component })
      return () => slotEntries.delete(options.name)
    },
  }

  const services = { sessions, uiWorkspace, slots }
  const ctx = {
    ...services,
    get(name) {
      return services[name]
    },
    effect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    },
    on(event, listener) {
      const bucket = events.get(event) ?? []
      bucket.push(listener)
      events.set(event, bucket)
      const stop = () => {
        const current = events.get(event)
        if (!current) return
        const index = current.indexOf(listener)
        if (index !== -1) current.splice(index, 1)
      }
      eventDisposers.push(stop)
      return stop
    },
  }

  const api = definition.factory(name => {
    assert.equal(name, 'react')
    return react
  })
  api.apply(ctx)

  let unloaded = false
  function unload() {
    if (unloaded) return
    unloaded = true
    for (let index = effectCleanups.length - 1; index >= 0; index -= 1) effectCleanups[index]()
    for (const stop of eventDisposers) stop()
    globalThis.fetch = previousFetch
    console.error = previousError
  }
  t.after(unload)

  return {
    api,
    state,
    fetchCalls,
    openCalls,
    errors,
    slotEntries,
    setMainView,
    renderCommand(sessionId = SOURCE, text = STARTED, kind = 'success') {
      const { component } = slotEntries.get('conversation.chat.commandview')
      const row = component({
        sessionId,
        node: { name: 'handoff-continue', outcome: { kind, text } },
        t: key => key,
      })
      return row.type(row.props)
    },
    dispatchCommand(name = 'handoff-continue', result = { kind: 'success', text: STARTED }, sessionId = SOURCE) {
      for (const listener of [...(events.get('command/executed') ?? [])]) {
        listener(sessionId, name, result)
      }
    },
    unload,
  }
}

function leadingIcon(rendered) {
  const [, row] = rendered.children
  const [leading] = row.children
  return leading.children[0]
}

function isSpinning(rendered) {
  return leadingIcon(rendered).props.className === 'handoff-continue-spinner'
}

test('client 只在 handoff-continue 的正文命令结果位置注册', t => {
  const harness = createHarness(t)

  assert.equal(definition.id, 'handoff-continue')
  assert.deepEqual(harness.api.inject, ['sessions', 'uiWorkspace', 'slots'])
  assert.deepEqual([...harness.slotEntries.values()].map(entry => entry.options), [{
    name: 'conversation.chat.commandview', key: 'handoff-continue', locale: 'chat',
  }])
})

test('只有本命令的成功结果会启动状态查询', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('GENERATING'),
  })

  harness.dispatchCommand('other-command', { kind: 'success' })
  harness.dispatchCommand('handoff-continue', { kind: 'error', text: '忙碌' })
  await delay(50)
  assert.equal(harness.fetchCalls.length, 0)

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '首次状态查询')
  assert.equal(
    harness.fetchCalls[0].url,
    `/handoff-continue/api/state?sessionId=${SOURCE}`,
  )
  assert.equal(harness.fetchCalls[0].init.method, 'GET')
  assert.equal(harness.fetchCalls[0].init.credentials, 'same-origin')
  assert.equal(harness.fetchCalls[0].init.cache, 'no-store')
})

test('生成图标立即显示在本次源会话的结果行，保留原文和编号', t => {
  const harness = createHarness(t)
  const previous = '已开始交接：85cccfa7-cba2-4c10-9566-1658de12da9f'

  assert.equal(isSpinning(harness.renderCommand()), false)
  harness.dispatchCommand()
  const running = harness.renderCommand()
  const [, row] = running.children
  const [, title, separator, summary] = row.children
  assert.equal(isSpinning(running), true)
  assert.equal(leadingIcon(running).children[0].length, 8)
  assert.equal(title.children[0], 'handoff-continue')
  assert.equal(separator.props['aria-hidden'], true)
  assert.equal(summary.children[0], STARTED)

  harness.setMainView(OTHER)
  assert.equal(isSpinning(harness.renderCommand(OTHER)), false)
  harness.setMainView(SOURCE)
  assert.equal(isSpinning(harness.renderCommand()), true)
  assert.equal(isSpinning(harness.renderCommand(SOURCE, previous)), false)
  assert.equal(isSpinning(harness.renderCommand(SOURCE, STARTED, 'error')), false)
})

test('文件写好后恢复终端图标，继续查询直到打开新会话', async t => {
  const responses = ['GENERATING', 'FILE_READY', 'COMPLETED']
  const harness = createHarness(t, {
    fetch: call => hostState(responses[call.index], { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  assert.equal(isSpinning(harness.renderCommand()), true)
  await waitFor(() => !isSpinning(harness.renderCommand()), '恢复终端图标')
  assert.equal(leadingIcon(harness.renderCommand()).props['data-icon'], 'dsw-icon-api-outline-regular')
  assert.equal(harness.fetchCalls.length, 2)
  assert.equal(harness.openCalls.length, 0)
  await waitFor(() => harness.openCalls.length === 1, '自动打开新会话')
  assert.deepEqual(harness.openCalls, [TARGET])
  assert.equal(harness.fetchCalls.length, 3)
})

test('完成后自动打开新会话并停止轮询', async t => {
  let calls = 0
  const harness = createHarness(t, {
    fetch: () => hostState(calls++ === 0 ? 'GENERATING' : 'COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '首次状态查询')
  await waitFor(() => harness.openCalls.length === 1, '自动打开新会话')
  assert.deepEqual(harness.openCalls, [TARGET])
  assert.equal(harness.state.byId[TARGET].retainedBy.mainView, 1)
  await delay(500)
  assert.equal(harness.openCalls.length, 1)
  assert.equal(harness.fetchCalls.length, 2)
})

test('当前主视图为空时也自动打开新会话', async t => {
  const harness = createHarness(t, {
    byId: { [SOURCE]: { retainedBy: { mainView: 0 } } },
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.openCalls.length === 1, '自动打开新会话')
  assert.deepEqual(harness.openCalls, [TARGET])
})

test('新会话已是当前主视图时不再打开', async t => {
  const harness = createHarness(t, {
    byId: {
      [SOURCE]: { retainedBy: { mainView: 0 } },
      [TARGET]: { retainedBy: { mainView: 1 } },
    },
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '状态查询')
  await delay(100)
  assert.equal(harness.openCalls.length, 0)
  assert.equal(harness.fetchCalls.length, 1)
})

test('用户正在查看其他聊天时不自动切换', async t => {
  const harness = createHarness(t, {
    byId: {
      [SOURCE]: { retainedBy: { mainView: 0 } },
      [OTHER]: { retainedBy: { mainView: 1 } },
    },
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '状态查询')
  await delay(100)
  assert.equal(harness.openCalls.length, 0)
  assert.equal(harness.state.byId[OTHER].retainedBy.mainView, 1)
  assert.equal(harness.fetchCalls.length, 1)
})

test('失败时记录错误并停止轮询', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('FAILED', {
      failedState: 'NEW_SESSION_CREATED',
      newSessionId: TARGET,
      error: '拒绝投递',
    }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.errors.length === 1, '失败日志')
  assert.equal(isSpinning(harness.renderCommand()), false)
  await delay(500)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  assert.match(harness.errors[0], /交接失败/)
  assert.match(harness.errors[0], /拒绝投递/)
})

test('状态查询网络失败后记录错误并停止', async t => {
  const harness = createHarness(t, {
    fetch() {
      return Promise.reject(new Error('网络断开'))
    },
  })

  harness.dispatchCommand()
  await waitFor(() => harness.errors.length === 1, '网络错误日志')
  assert.equal(isSpinning(harness.renderCommand()), false)
  await delay(500)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  assert.match(harness.errors[0], /查询交接状态失败/)
  assert.match(harness.errors[0], /网络断开/)
})

test('完成状态缺少新会话标识时记录错误', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('COMPLETED'),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.errors.length === 1, '缺少目标日志')
  await delay(100)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  assert.match(harness.errors[0], /没有返回新会话标识/)
})

test('卸载时中止状态查询', async t => {
  let signal
  const harness = createHarness(t, {
    fetch(call) {
      signal = call.signal
      return new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    },
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '首次状态查询')
  assert.ok(signal)
  assert.equal(signal.aborted, false)
  assert.equal(isSpinning(harness.renderCommand()), true)
  harness.unload()
  assert.equal(signal.aborted, true)
  assert.equal(harness.slotEntries.size, 0)

  harness.dispatchCommand()
  await delay(50)
  assert.equal(harness.fetchCalls.length, 1)
})

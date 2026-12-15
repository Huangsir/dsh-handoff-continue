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

function createElement(type, props, ...children) {
  const flat = []
  const append = value => {
    if (Array.isArray(value)) value.forEach(append)
    else if (value !== undefined && value !== null && value !== false && value !== true) flat.push(value)
  }
  children.forEach(append)
  return { type, props: props ?? {}, children: flat }
}

const ReactStub = {
  createElement,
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

function textOf(node) {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('\n')
  if (!node || typeof node !== 'object') return ''
  return node.children.map(textOf).join('\n')
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return undefined
}

function button(tree, action) {
  return findNode(tree, node => node.type === 'button' && node.props['data-action'] === action)
}

function translate(key, params) {
  const templates = {
    failedAt: '@failedAt {stage}',
    openFailed: '@openFailed {error}',
  }
  let text = templates[key] ?? '@' + key
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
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
  const registrations = []
  const localeRegistrations = []
  const injectCalls = []
  const fetchCalls = []
  const openCalls = []
  const events = new Map()
  const effectCleanups = []
  const eventDisposers = []
  let component
  let slotName

  const previousFetch = globalThis.fetch
  globalThis.fetch = (url, init = {}) => {
    const call = { url, init, signal: init.signal, index: fetchCalls.length }
    fetchCalls.push(call)
    const result = options.fetch?.(call)
    return result === undefined ? new Promise(() => {}) : Promise.resolve(result)
  }

  const slots = {
    inject(name, callback) {
      injectCalls.push(name)
      slotName = name
      return callback()
    },
    register(config, value) {
      registrations.push(config)
      component = value
      return () => {}
    },
  }

  const locale = {
    register(namespace, dictionaries) {
      localeRegistrations.push({ namespace, dictionaries })
      return () => {}
    },
    bind(namespace) {
      assert.equal(namespace, 'handoff-continue')
      return translate
    },
  }

  const sessions = {
    list: {
      getSnapshot() {
        return { byId: state.byId }
      },
    },
    retainInfo(sessionId) {
      return {
        getSnapshot() {
          return {
            retainedBy: state.byId[sessionId]?.retainedBy ?? { mainView: 0 },
          }
        },
      }
    },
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

  const uiWorkspace = {
    openSession(sessionId) {
      openCalls.push(sessionId)
      if (options.openSession) options.openSession(sessionId)
      else setMainView(sessionId)
    },
  }

  const services = { slots, locale, sessions, uiWorkspace }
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
    return ReactStub
  })
  api.apply(ctx)

  let unloaded = false
  function unload() {
    if (unloaded) return
    unloaded = true
    for (let index = effectCleanups.length - 1; index >= 0; index -= 1) effectCleanups[index]()
    for (const stop of eventDisposers) stop()
    globalThis.fetch = previousFetch
  }
  t.after(unload)

  return {
    api,
    state,
    fetchCalls,
    openCalls,
    registrations,
    localeRegistrations,
    injectCalls,
    component: () => component,
    slotName: () => slotName,
    render() {
      assert.equal(typeof component, 'function')
      return component({ t: translate })
    },
    setMainView,
    dispatchCommand(name = 'handoff-continue', result = { kind: 'success', text: '已开始交接' }, sessionId = SOURCE) {
      for (const listener of [...(events.get('command/executed') ?? [])]) {
        listener(sessionId, name, result)
      }
    },
    unload,
  }
}

test('client 注册语言、浮层和命令监听，且无记录时不渲染', t => {
  const harness = createHarness(t)

  assert.deepEqual(definition.id, 'handoff-continue')
  assert.deepEqual(harness.api.inject, ['slots', 'locale', 'sessions', 'uiWorkspace'])
  assert.deepEqual(harness.injectCalls, ['shell.overlay'])
  assert.equal(harness.slotName(), 'shell.overlay')
  assert.equal(harness.registrations.length, 1)
  assert.equal(harness.registrations[0].name, 'shell.overlay')
  assert.equal(harness.registrations[0].locale, 'handoff-continue')
  assert.equal(harness.localeRegistrations.length, 1)
  assert.equal(harness.localeRegistrations[0].namespace, 'handoff-continue')
  assert.deepEqual(
    Object.keys(harness.localeRegistrations[0].dictionaries).sort(),
    ['en', 'zh'],
  )
  const dictionaries = harness.localeRegistrations[0].dictionaries
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort())
  assert.equal(typeof dictionaries.zh.regionLabel, 'string')
  assert.equal(harness.render(), null)
})

test('只有本命令的成功结果会启动状态查询', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('GENERATING'),
  })

  harness.dispatchCommand('other-command', { kind: 'success' })
  harness.dispatchCommand('handoff-continue', { kind: 'error', text: '忙碌' })
  await delay(50)
  assert.equal(harness.fetchCalls.length, 0)
  assert.equal(harness.render(), null)

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '首次状态查询')
  assert.equal(
    harness.fetchCalls[0].url,
    `/handoff-continue/api/state?sessionId=${SOURCE}`,
  )
  assert.equal(harness.fetchCalls[0].init.method, 'GET')
  assert.equal(harness.fetchCalls[0].init.credentials, 'same-origin')
  assert.equal(harness.fetchCalls[0].init.cache, 'no-store')
  assert.match(textOf(harness.render()), /@generating/)
})

test('完成后只自动打开一次新会话并移除卡片', async t => {
  let calls = 0
  const harness = createHarness(t, {
    fetch: () => hostState(calls++ === 0 ? 'GENERATING' : 'COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '首次状态查询')
  await waitFor(() => /@generating/.test(textOf(harness.render()) ?? ''), '生成中状态')
  assert.equal(harness.openCalls.length, 0)

  await waitFor(() => harness.openCalls.length === 1, '自动打开新会话')
  assert.deepEqual(harness.openCalls, [TARGET])
  assert.equal(harness.state.byId[TARGET].retainedBy.mainView, 1)
  await delay(500)
  assert.equal(harness.openCalls.length, 1)
  assert.equal(harness.fetchCalls.length, 2)
  assert.equal(harness.render(), null)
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

test('新会话已是当前主视图时仅移除卡片', async t => {
  const harness = createHarness(t, {
    byId: {
      [SOURCE]: { retainedBy: { mainView: 0 } },
      [TARGET]: { retainedBy: { mainView: 1 } },
    },
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => harness.fetchCalls.length === 1, '状态查询')
  await waitFor(() => harness.render() === null, '移除卡片')
  await delay(50)
  assert.equal(harness.openCalls.length, 0)
})

test('用户正在查看其他聊天时不自动切换，保留打开按钮', async t => {
  const harness = createHarness(t, {
    byId: {
      [SOURCE]: { retainedBy: { mainView: 0 } },
      [OTHER]: { retainedBy: { mainView: 1 } },
    },
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
  })

  harness.dispatchCommand()
  await waitFor(() => /@completedAway/.test(textOf(harness.render()) ?? ''), '完成提示')
  assert.equal(harness.openCalls.length, 0)
  assert.equal(harness.state.byId[OTHER].retainedBy.mainView, 1)
  const open = button(harness.render(), 'open')
  assert.ok(open)
  open.props.onClick()
  assert.deepEqual(harness.openCalls, [TARGET])
  assert.equal(harness.state.byId[TARGET].retainedBy.mainView, 1)
  assert.equal(harness.render(), null)
})

test('无法确认主视图切换时保留卡片并提示，且不重试打开', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('COMPLETED', { newSessionId: TARGET }),
    openSession() {},
  })

  harness.dispatchCommand()
  await waitFor(() => harness.openCalls.length === 1, '自动打开请求')
  await waitFor(() => /@openUnverified/.test(textOf(harness.render()) ?? ''), '未切换提示')
  await delay(500)
  assert.equal(harness.openCalls.length, 1)
  assert.equal(harness.fetchCalls.length, 1)
  assert.match(textOf(harness.render()), /@completedAway/)

  harness.setMainView(TARGET)
  button(harness.render(), 'open').props.onClick()
  assert.equal(harness.openCalls.length, 2)
  assert.equal(harness.render(), null)
})

test('宿主失败会显示失败阶段、错误与可用操作', async t => {
  const failedFetch = t => createHarness(t, {
    byId: {
      [SOURCE]: { retainedBy: { mainView: 0 } },
      [OTHER]: { retainedBy: { mainView: 1 } },
    },
    fetch: () => hostState('FAILED', {
      failedState: 'NEW_SESSION_CREATED',
      newSessionId: TARGET,
      error: '拒绝投递',
    }),
  })
  const harness = failedFetch(t)

  harness.dispatchCommand()
  await waitFor(() => /拒绝投递/.test(textOf(harness.render()) ?? ''), '失败信息')
  await delay(500)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  const tree = harness.render()
  const text = textOf(tree)
  assert.match(text, /@failed/)
  assert.match(text, /@failedAt @stageNewSessionCreated/)
  assert.match(text, /拒绝投递/)
  assert.ok(button(tree, 'open'))
  assert.ok(button(tree, 'close'))
})

test('宿主失败且已经创建新会话时仍可手动打开', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('FAILED', {
      failedState: 'NEW_SESSION_CREATED',
      newSessionId: TARGET,
      error: '拒绝投递',
    }),
  })

  harness.dispatchCommand()
  await waitFor(() => /拒绝投递/.test(textOf(harness.render()) ?? ''), '失败信息')
  assert.equal(harness.openCalls.length, 0)
  const open = button(harness.render(), 'open')
  assert.ok(open)
  open.props.onClick()
  assert.deepEqual(harness.openCalls, [TARGET])
  assert.equal(harness.state.byId[TARGET].retainedBy.mainView, 1)
  assert.equal(harness.render(), null)
})

test('状态查询网络失败后显示错误并停止，不再请求', async t => {
  const harness = createHarness(t, {
    fetch() {
      return Promise.reject(new Error('网络断开'))
    },
  })

  harness.dispatchCommand()
  await waitFor(() => /网络断开/.test(textOf(harness.render()) ?? ''), '网络错误')
  await delay(500)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  const tree = harness.render()
  const text = textOf(tree)
  assert.match(text, /@failed/)
  assert.equal(text.split('网络断开').length - 1, 1)
  assert.equal(button(tree, 'open'), undefined)
  assert.ok(button(tree, 'close'))
})

test('完成状态缺少新会话标识时提示失败且不打开', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('COMPLETED'),
  })

  harness.dispatchCommand()
  await waitFor(() => /@missingTarget/.test(textOf(harness.render()) ?? ''), '缺少目标提示')
  await delay(50)
  assert.equal(harness.fetchCalls.length, 1)
  assert.equal(harness.openCalls.length, 0)
  const tree = harness.render()
  assert.match(textOf(tree), /@failed/)
  assert.equal(button(tree, 'open'), undefined)
  assert.ok(button(tree, 'close'))
})

test('失败卡片可关闭', async t => {
  const harness = createHarness(t, {
    fetch: () => hostState('FAILED', {
      failedState: 'FILE_READY',
      error: '归档失败',
    }),
  })

  harness.dispatchCommand()
  await waitFor(() => /归档失败/.test(textOf(harness.render()) ?? ''), '失败信息')
  button(harness.render(), 'close').props.onClick()
  assert.equal(harness.render(), null)
})

test('卸载时中止状态查询、清除卡片并移除命令监听', async t => {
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
  harness.unload()
  assert.equal(signal.aborted, true)
  assert.equal(harness.render(), null)

  harness.dispatchCommand()
  await delay(50)
  assert.equal(harness.fetchCalls.length, 1)
})

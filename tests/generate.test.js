import test from 'node:test'
import assert from 'node:assert/strict'
import { HANDOFF_TEMPLATE, SUBMIT_TOOL, TURN_INSTRUCTION, buildInstruction, generateHandoff, selectionFor } from '../generate.js'

const SELECTION = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }
const METADATA = {
  sourceTitle: '实现交接',
  workspaceId: 'workspace-1',
  cwd: '/repo',
  agentPreset: 'plan',
  selection: SELECTION,
  generatedAt: '2026-12-15 16:00:00 (Asia/Shanghai)',
}
const MARKDOWN = '# Session Handoff\n- 任务目标：测试生成\n'

function chunksFor(extra = []) {
  return [
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'call-1',
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({ markdown: MARKDOWN }),
      },
    },
    { type: 'finish', reason: { kind: 'stop' } },
    ...extra,
  ]
}

function makeHarness(chunks, metadata = METADATA) {
  const calls = []
  const agent = {
    session: {
      id: 'source-session',
      deriveMessages() {
        return [
          { role: 'system', content: [{ type: 'text', text: '系统提示' }] },
          { role: 'user', content: [{ type: 'text', text: '现有对话' }] },
        ]
      },
      toolHistory() {
        throw new Error('生成请求不应读取 toolHistory')
      },
    },
    model: {
      current() {
        return SELECTION
      },
    },
    options: {},
  }
  const ctx = {
    llm: {
      stream(options) {
        calls.push(options)
        return (async function* stream() {
          for (const chunk of chunks) yield chunk
        })()
      },
    },
  }
  return { agent, ctx, calls }
}

function generate(harness, options = {}) {
  return generateHandoff({
    ctx: harness.ctx,
    agent: harness.agent,
    metadata: options.metadata ?? METADATA,
    focus: options.focus ?? '继续实现',
    signal: options.signal ?? new AbortController().signal,
  })
}

test('生成请求保留当前对话、仅暴露提交工具，并返回提交的 Markdown', async () => {
  const harness = makeHarness(chunksFor())
  const result = await generate(harness, { focus: '先检查客户端' })

  assert.deepEqual(result, { markdown: MARKDOWN, selection: SELECTION })
  assert.equal(harness.calls.length, 1)
  const request = harness.calls[0]
  assert.equal(request.provider, SELECTION.provider)
  assert.equal(request.model, SELECTION.model)
  assert.equal(request.reasoningEffort, SELECTION.reasoningEffort)
  assert.equal(request.sessionId, 'source-session')
  assert.equal('toolHistory' in request, false)
  assert.equal(request.tools.length, 1)
  assert.equal(request.tools[0].name, SUBMIT_TOOL)
  assert.equal(request.tools[0].parameters.required.includes('markdown'), true)
  assert.equal(request.messages.length, 3)
  assert.equal(request.messages[0].role, 'system')
  assert.equal(request.messages[1].role, 'user')
  assert.equal(request.messages[2].role, 'user')
  assert.match(request.messages[2].content[0].text, /用户指定的下一会话重点：先检查客户端/)
  assert.equal(request.messages[2].content[0].text.includes(HANDOFF_TEMPLATE), true)
})

test('未指定重点时指令仍包含最低模板与仓库核实要求', async () => {
  const harness = makeHarness(chunksFor())
  await generate(harness, { focus: '' })
  const instruction = harness.calls[0].messages.at(-1).content[0].text
  assert.match(instruction, /用户没有指定额外的下一会话重点/)
  assert.equal(instruction.includes(HANDOFF_TEMPLATE), true)
  assert.match(instruction, /不要猜测交接文件保存位置/)
})

test('指令由独立 prompt 文件生成，并附加动态内容和提交要求', () => {
  const instruction = buildInstruction(METADATA, '继续实现')
  assert.doesNotMatch(instruction, /\[(?:插件核实的事实|用户指定的下一会话重点|交接文档模板|提交工具名)\]/)
  assert.match(instruction, /在本请求中只调用一次工具 handoff_continue_submit/)
  assert.equal(instruction.startsWith('Write a handoff document summarising the current conversation'), true)
  assert.equal(instruction.includes(HANDOFF_TEMPLATE), true)
})

test('提交工具的参数可以来自多个 tool-call-delta 和 block-end', async () => {
  const args = JSON.stringify({ markdown: MARKDOWN })
  const chunks = [
    { type: 'tool-call-delta', index: 0, id: 'call-1', name: SUBMIT_TOOL, argumentsDelta: args.slice(0, 12) },
    { type: 'tool-call-delta', index: 0, argumentsDelta: args.slice(12) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: SUBMIT_TOOL, arguments: args } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const harness = makeHarness(chunks)
  const result = await generate(harness)
  assert.deepEqual(result, { markdown: MARKDOWN, selection: SELECTION })
})

test('提交工具只调用一次且必须属于本次请求', async () => {
  const noCall = makeHarness([{ type: 'finish', reason: { kind: 'stop' } }])
  await assert.rejects(generate(noCall), /模型没有唯一调用交接提交工具/)

  const twice = makeHarness([
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'call-1',
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({ markdown: MARKDOWN }),
      },
    },
    {
      type: 'block-end',
      index: 1,
      block: {
        type: 'tool-call',
        id: 'call-2',
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({ markdown: MARKDOWN }),
      },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(generate(twice), /模型没有唯一调用交接提交工具/)

  const wrong = makeHarness([
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'call-1',
        name: 'read_file',
        arguments: JSON.stringify({ markdown: MARKDOWN }),
      },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(generate(wrong), /模型调用了不允许的工具：read_file/)
})

test('提交参数不是有效 JSON 或缺少 markdown 时拒绝', async () => {
  const badJson = makeHarness([
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call-1', name: SUBMIT_TOOL, arguments: '{' },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(generate(badJson), /参数不是有效 JSON/)

  const missing = makeHarness([
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call-1', name: SUBMIT_TOOL, arguments: '{}' },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(generate(missing), /缺少 markdown 参数/)
})

test('没有正常结束、达到上限、模型错误或中止时拒绝', async () => {
  const noFinish = makeHarness([])
  await assert.rejects(generate(noFinish), /交接生成没有正常结束/)

  const maxTokens = makeHarness([
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'call-1',
        name: SUBMIT_TOOL,
        arguments: JSON.stringify({ markdown: MARKDOWN }),
      },
    },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  await assert.rejects(generate(maxTokens), /达到输出上限/)

  const failed = makeHarness([{ type: 'finish', reason: { kind: 'error', failure: { message: '上游不可用' } } }])
  await assert.rejects(generate(failed), /上游不可用/)

  const aborted = makeHarness([{ type: 'finish', reason: { kind: 'aborted' } }])
  await assert.rejects(generate(aborted), /模型调用失败/)

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(generate(makeHarness(chunksFor()), { signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError')
    return true
  })
})

test('模型选择依次读取当前选择、请求头和 Agent 选项', () => {
  const live = {
    session: { requestHeader: () => undefined },
    model: { current: () => SELECTION },
    options: {},
  }
  assert.deepEqual(selectionFor(live), SELECTION)

  const recorded = {
    session: {
      requestHeader: () => ({ config: { provider: 'recorded-provider', model: 'recorded-model' } }),
    },
    model: { current: () => undefined },
    options: {},
  }
  assert.deepEqual(selectionFor(recorded), { provider: 'recorded-provider', model: 'recorded-model' })

  const fallback = {
    session: { requestHeader: () => undefined },
    model: { current: () => undefined },
    options: { provider: 'option-provider', model: 'option-model', reasoningEffort: 'low' },
  }
  assert.deepEqual(selectionFor(fallback), {
    provider: 'option-provider',
    model: 'option-model',
    reasoningEffort: 'low',
  })

  assert.throws(() => selectionFor({
    session: { requestHeader: () => undefined },
    model: { current: () => undefined },
    options: {},
  }), /没有可用的模型选择/)
})

test('指令列出由插件核实的会话事实', () => {
  const instruction = buildInstruction(METADATA, '')
  assert.match(instruction, /会话标题：实现交接/)
  assert.match(instruction, /Workspace：workspace-1/)
  assert.match(instruction, /Workspace 路径 \/ cwd：\/repo/)
  assert.match(instruction, /Agent Preset：plan/)
  assert.match(instruction, /模型：model-a（provider-a）/)
  assert.match(instruction, /生成时间 \/ 时区：2026-12-15 16:00:00 \(Asia\/Shanghai\)/)
  assert.equal(TURN_INSTRUCTION, '请先核实当前仓库状态，再继续执行。')
})

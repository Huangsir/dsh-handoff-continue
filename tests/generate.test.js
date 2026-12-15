import test from 'node:test'
import assert from 'node:assert/strict'
import { TURN_INSTRUCTION, buildInstruction, generateHandoff, selectionFor } from '../generate.js'

const SELECTION = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }
const METADATA = {
  sourceTitle: '实现交接',
  workspaceId: 'workspace-1',
  cwd: '/repo',
  agentPreset: 'plan',
  selection: SELECTION,
  generatedAt: '2026-12-15 16:00:00 (Asia/Shanghai)',
}
const MARKDOWN = '# Session Handoff\n- Task goal: test generation\n'

function chunksFor(extra = []) {
  return [
    { type: 'text-delta', index: 0, text: MARKDOWN },
    { type: 'block-end', index: 0, block: { type: 'text', text: MARKDOWN } },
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

test('生成请求保留当前对话、不提供工具，并返回模型输出的 Markdown', async () => {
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
  assert.equal('tools' in request, false)
  assert.equal(request.messages.length, 3)
  assert.equal(request.messages[0].role, 'system')
  assert.equal(request.messages[1].role, 'user')
  assert.equal(request.messages[2].role, 'user')
  assert.match(request.messages[2].content[0].text, /用户指定的下一会话重点：先检查客户端/)
})

test('未指定重点时指令仍包含仓库核实要求', async () => {
  const harness = makeHarness(chunksFor())
  await generate(harness, { focus: '' })
  const instruction = harness.calls[0].messages.at(-1).content[0].text
  assert.match(instruction, /用户没有指定额外的下一会话重点/)
  assert.match(instruction, /不要猜测交接文件保存位置/)
})

test('指令由独立 prompt 文件生成，并附加动态内容和输出要求', () => {
  const instruction = buildInstruction(METADATA, '继续实现')
  assert.doesNotMatch(instruction, /\[(?:插件核实的事实|用户指定的下一会话重点|交接文档模板|输出要求)\]/)
  assert.match(instruction, /把完整 Markdown 直接作为回复文本输出/)
  assert.equal(instruction.startsWith('Write a handoff document summarising the current conversation'), true)
})

test('文字可以来自多个 text-delta，block-end 给出完整块', async () => {
  const chunks = [
    { type: 'text-delta', index: 0, text: MARKDOWN.slice(0, 10) },
    { type: 'text-delta', index: 0, text: MARKDOWN.slice(10) },
    { type: 'block-end', index: 0, block: { type: 'text', text: MARKDOWN } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const harness = makeHarness(chunks)
  const result = await generate(harness)
  assert.deepEqual(result, { markdown: MARKDOWN, selection: SELECTION })
})

test('只有 text-delta 时按顺序拼接', async () => {
  const harness = makeHarness([
    { type: 'text-delta', index: 0, text: MARKDOWN.slice(0, 10) },
    { type: 'text-delta', index: 0, text: MARKDOWN.slice(10) },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = await generate(harness)
  assert.deepEqual(result, { markdown: MARKDOWN, selection: SELECTION })
})

test('模型没有输出任何文字时拒绝', async () => {
  const empty = makeHarness([{ type: 'finish', reason: { kind: 'stop' } }])
  await assert.rejects(generate(empty), /模型没有输出交接内容/)

  const blank = makeHarness([
    { type: 'text-delta', index: 0, text: ' \n' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(generate(blank), /模型没有输出交接内容/)
})

test('没有正常结束、达到上限、模型错误或中止时拒绝', async () => {
  const noFinish = makeHarness([])
  await assert.rejects(generate(noFinish), /交接生成没有正常结束/)

  const maxTokens = makeHarness([
    { type: 'text-delta', index: 0, text: MARKDOWN },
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

import { readFileSync } from 'node:fs'

export const SUBMIT_TOOL = 'handoff_continue_submit'

export const TURN_INSTRUCTION = '请先核实当前仓库状态，再继续执行。'

const HANDOFF_PROMPT = readFileSync(new URL('./HANDOFF_PROMPT.md', import.meta.url), 'utf8').trimEnd()
export const HANDOFF_TEMPLATE = readFileSync(new URL('./HANDOFF_TEMPLATE.md', import.meta.url), 'utf8').trimEnd()

export function formatGeneratedAt(now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  const formatted = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).format(now)
  return `${formatted} (${timeZone})`
}

export function selectionFor(agent) {
  const live = agent.model?.current?.()
  if (live && typeof live.provider === 'string' && typeof live.model === 'string') {
    return {
      provider: live.provider,
      model: live.model,
      ...(live.reasoningEffort === undefined ? {} : { reasoningEffort: live.reasoningEffort }),
    }
  }
  const recorded = agent.session?.requestHeader?.()?.config
  if (recorded && typeof recorded.provider === 'string' && typeof recorded.model === 'string') {
    return {
      provider: recorded.provider,
      model: recorded.model,
      ...(recorded.reasoningEffort === undefined ? {} : { reasoningEffort: recorded.reasoningEffort }),
    }
  }
  const options = agent.options
  if (options && typeof options.provider === 'string' && typeof options.model === 'string') {
    return {
      provider: options.provider,
      model: options.model,
      ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    }
  }
  throw new Error('源会话没有可用的模型选择')
}

export function buildInstruction(metadata, focus) {
  const facts = [
    `- 会话标题：${metadata.sourceTitle ?? '（尚未命名）'}`,
    `- Workspace：${metadata.workspaceId ?? '（不在 Workspace 列表中）'}`,
    `- Workspace 路径 / cwd：${metadata.cwd ?? '（未记录）'}`,
    `- Agent Preset：${metadata.agentPreset ?? '（无）'}`,
    `- 模型：${metadata.selection.model}（${metadata.selection.provider}）`,
    `- 生成时间 / 时区：${metadata.generatedAt}`,
  ].join('\n')
  const focusText = focus.length > 0
    ? `用户指定的下一会话重点：${focus}`
    : '用户没有指定额外的下一会话重点。'
  return `${HANDOFF_PROMPT}

以下事实由插件核实，可直接写入交接，不要猜测缺失值：
${facts}

${focusText}

文件由插件保存，不要猜测交接文件保存位置，也不要写文件。

使用且只使用下面的 Markdown 模板作为最低章节：

${HANDOFF_TEMPLATE}

提交要求：
- 在本请求中只调用一次工具 ${SUBMIT_TOOL}，把完整 Markdown 放入 markdown 参数。
- 不要把 Markdown 作为普通回复文本提交，也不要调用其他工具。
- 提交的 Markdown 必须保留上面的最低章节，并以 # Session Handoff 开头。`
}

function submitTool() {
  return {
    name: SUBMIT_TOOL,
    description: '提交完整、可独立阅读的会话交接 Markdown。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        markdown: {
          type: 'string',
          description: '完整 Markdown，必须以 # Session Handoff 开头。',
        },
      },
      required: ['markdown'],
    },
  }
}

function requestMessages(session, instruction) {
  const history = session.deriveMessages()
  return [
    ...history,
    { role: 'user', content: [{ type: 'text', text: instruction }] },
  ]
}

function failureText(reason) {
  if (reason.kind === 'error' || reason.kind === 'aborted') {
    const message = reason.failure?.message
    return typeof message === 'string' && message.length > 0 ? message : '模型调用失败'
  }
  return '未知的模型结束原因'
}

/**
 * Ask the source conversation's current model for one submitted handoff.
 * This runs under the caller's maintenance task and performs no model retry.
 */
export async function generateHandoff({ ctx, agent, metadata, focus, signal }) {
  const selection = metadata.selection ?? selectionFor(agent)
  const instruction = buildInstruction({ ...metadata, selection }, focus)
  const options = {
    ...selection,
    messages: requestMessages(agent.session, instruction),
    tools: [submitTool()],
    sessionId: agent.session.id,
    signal,
  }
  const calls = new Map()
  let finish
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'finish') {
      finish = chunk.reason
      continue
    }
    if (chunk.type === 'tool-call-delta') {
      const current = calls.get(chunk.index) ?? { id: chunk.id, name: chunk.name ?? '', arguments: '' }
      current.id = current.id ?? chunk.id
      if (chunk.name) current.name = chunk.name
      current.arguments += chunk.argumentsDelta
      calls.set(chunk.index, current)
      continue
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      calls.set(chunk.index, {
        id: chunk.block.id,
        name: chunk.block.name,
        arguments: chunk.block.arguments,
      })
    }
  }
  signal.throwIfAborted()
  if (finish === undefined) {
    throw new Error('交接生成没有正常结束')
  }
  if (finish.kind === 'max-tokens') {
    throw new Error('交接生成达到输出上限，内容不完整')
  }
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    throw new Error(failureText(finish))
  }
  if (calls.size !== 1) {
    throw new Error('模型没有唯一调用交接提交工具')
  }
  const call = [...calls.values()][0]
  if (call.name !== SUBMIT_TOOL) {
    throw new Error(`模型调用了不允许的工具：${call.name || '未命名工具'}`)
  }
  let input
  try {
    input = JSON.parse(call.arguments)
  } catch {
    throw new Error('交接提交工具的参数不是有效 JSON')
  }
  if (!input || typeof input !== 'object' || typeof input.markdown !== 'string') {
    throw new Error('交接提交工具缺少 markdown 参数')
  }
  return { markdown: input.markdown, selection }
}

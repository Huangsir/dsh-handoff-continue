import { readFileSync } from 'node:fs'

export const TURN_INSTRUCTION = '请先核实当前仓库状态，再继续执行。'

const HANDOFF_PROMPT = readFileSync(new URL('./HANDOFF_PROMPT.md', import.meta.url), 'utf8').trimEnd()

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

输出要求：把完整 Markdown 直接作为回复文本输出，不要输出 Markdown 以外的说明。`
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
 * Ask the source conversation's current model for the handoff Markdown as plain reply text.
 * This runs under the caller's maintenance task and performs no model retry.
 */
export async function generateHandoff({ ctx, agent, metadata, focus, signal }) {
  const selection = metadata.selection ?? selectionFor(agent)
  const instruction = buildInstruction({ ...metadata, selection }, focus)
  const options = {
    ...selection,
    messages: requestMessages(agent.session, instruction),
    sessionId: agent.session.id,
    signal,
  }
  const texts = new Map()
  let finish
  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'finish') {
      finish = chunk.reason
      continue
    }
    if (chunk.type === 'text-delta') {
      texts.set(chunk.index, (texts.get(chunk.index) ?? '') + chunk.text)
      continue
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      texts.set(chunk.index, chunk.block.text)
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
  const markdown = [...texts.values()].join('')
  if (markdown.trim().length === 0) {
    throw new Error('模型没有输出交接内容')
  }
  return { markdown, selection }
}

# handoff-continue

在 DeepSeek Harness（DSH）里，把当前任务交接给同一工作区的新会话：

```text
/handoff-continue [下一会话重点]
```

插件读取源会话的当前模型、标题、工作区、目录和 Agent Preset，生成一份 Markdown 交接，把文件正文作为新会话的首条用户消息，再由发起命令的页面打开新会话。源会话在文件写好后归档。

需要 DSH 0.3.x（`engines.dsh` 为 `^0.3.0-rc.2`）以及 Web 或 Desktop 交互客户端。

## 行为

1. **读取与生成**：生成前读取当前模型选择、源标题、Workspace、cwd、Agent Preset 和生成时间。随后通过当前模型的单独一次请求生成交接；该请求只提供 `handoff_continue_submit` 工具，生成的 Markdown 只通过这个工具提交。源会话的可见聊天记录不会追加这一轮。
2. **保存**：校验提交的 Markdown，包括最低章节、大小和疑似密钥或凭据，随后原子写入 Host 临时目录。文件位置是 `<os.tmpdir()>/dsh-handoff-continue/<handoffId>/HANDOFF.md`，不写入项目仓库。
3. **归档源会话**：文件写好后立即调用 Workspace 归档，并请求停止源会话的活动。这里是归档，不是永久删除；源会话的历史仍由 DSH 保存。
4. **新建目标会话**：在同一 Workspace 或目录创建普通的新会话，传入原来的 Agent Preset；新会话不继承源会话的聊天记录。源会话有标题时原样设置并固定，随后恢复当前模型和推理强度。
5. **投递**：插件读取 `HANDOFF.md` 的实际正文，连同“请先核实当前仓库状态，再继续执行。”作为新会话的首条用户消息提交。随后按顺序追加收集到的补充消息。
6. **完成与切换**：首条消息和补充消息被 Session Controller 接受后，事务记为完成，临时文件被清理。发起命令的页面看到完成后，如果当前仍停留在源会话或主视图为空，就打开新会话；如果你已经切到别的聊天，页面保持不动，只留下完成卡片和“打开新会话”按钮。

命令复用 `/compact` 的忙时语义：源会话正在执行轮次或已有维护任务时直接拒绝开始，不额外检查排队输入。同一源会话同时只允许一笔交接。

## 交接指令来源

[HANDOFF_PROMPT.md](HANDOFF_PROMPT.md) 直接使用 Matt Pocock 的 [handoff skill](https://github.com/mattpocock/skills) 正文，没有改写。插件不依赖该 skill，运行时也不会调用它。

生成时，插件在原文后面附加已核实的会话事实、用户指定的下一会话重点、最低章节模板和提交工具要求。这些由插件补充的内容不在 Matt 的原 skill 中；最低章节模板见 [HANDOFF_TEMPLATE.md](HANDOFF_TEMPLATE.md)。

## 补充消息

从交接开始生成到源会话归档前，在源会话排队的用户消息会被收集并传达到新会话。收集时先读取当时已排队的 `nextStep` 和 `nextTurn`，再监听之后插入的消息；只转发 `source.kind` 为 `user` 的文字块，保留原话和顺序，并按消息 ID 去重。图片、非用户来源的消息和内部提醒不会复制。每条补充消息作为独立用户消息追加在交接首条消息之后。

## 完成时机

事务完成的判据是首条交接消息和补充消息都被 Session Controller 接受，**不是新会话首轮运行成功**。插件不会等待新会话的模型回复、工具调用、审批或首轮失败；这些内容属于新会话自己的后续轮次。这条边界避免新会话运行很久时阻塞源会话交接。

## 不重试、不接管重启

- 生成失败、内容校验失败、归档失败、创建会话失败、配置恢复失败或消息投递失败时，事务进入失败状态，页面显示失败阶段和错误，不重试。
- 交接文件写入失败、归档失败或新建失败后不自动修复。失败时 `HANDOFF.md` 会保留在 Host 临时目录；若新会话已经创建，失败卡片仍提供手动打开入口。
- 进度和事务只在 Host 进程与发起命令的页面内存中保存。Host 重启后不恢复未完成的交接；刷新或关闭发起命令的页面，也不会重建进度卡片，但 Host 上的事务会继续。
- 不创建持久 journal，不在重启后接管源会话或目标会话。

## 限制

- 不调用 Matt 的 `/handoff` Skill，不注册 `/handoff`，也不修改已有 Skill。
- 不复制源 Session 的事件日志、附件或凭据，不自动提交 Git，不切换分支。
- 不提供永久删除会话的能力；源会话只被归档。
- 自动切换依赖 Web/Desktop 客户端和 `command/executed` 事件，不承诺 ACP 或无界面运行。
- 生成时会使用当前模型的当前选择发起一次请求。该请求会读取 `session.deriveMessages()` 中的当前上下文，但不把这次请求写回源会话聊天记录。

## 安装

用 `dsh plugin` 把插件加入指定 profile：

```sh
dsh plugin --profile web add github:Huangsir/dsh-handoff-continue
```

使用 Desktop 时把 `web` 换成 `desktop`。也可以安装本地 checkout：

```sh
dsh plugin --profile web add /absolute/path/to/handoff-continue
```

需要固定版本时，在 GitHub 规格后加标签（例如 `#v0.1.1`）。安装后重启对应的 DSH profile；插件不打包 `@deepseek-ai/*`，运行时使用 DSH 提供的服务。

## 开发与测试

```sh
cd handoff-continue
npm test
npm pack --dry-run
```

测试使用 Node.js 内置测试运行器，覆盖文档读写与校验、Host 事务顺序和客户端状态卡片。真实安装、自动切换、图标与语言展示、以及首条消息进入目标模型上下文，仍需在目标 DSH 版本中验证。

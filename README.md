# handoff-continue

[English](README.en.md) | 简体中文

在 DeepSeek Harness（DSH）里，把当前会话交接给同一工作区的新会话。插件会生成一份交接文档，归档当前会话，然后打开新会话继续工作。

## 安装

需要 DSH 0.3.x（`engines.dsh` 为 `^0.3.0-rc.2`）以及 Web 或 Desktop 客户端。

把插件加入 profile：

```sh
dsh plugin --profile web add github:Huangsir/dsh-handoff-continue
```

使用 Desktop 时，把 `web` 换成 `desktop`。也可以安装本地目录：

```sh
dsh plugin --profile web add /absolute/path/to/handoff-continue
```

需要固定版本时，在 GitHub 地址后加标签：

```sh
dsh plugin --profile web add github:Huangsir/dsh-handoff-continue#v0.1.5
```

安装后重启对应的 DSH profile。插件不打包 `@deepseek-ai/*`，运行时使用 DSH 提供的服务。

## 使用

在会话中输入：

```text
/handoff-continue [下一会话重点]
```

重点参数可选。后台生成交接文件时，源会话的「已开始交接」行首图标会旋转。交接完成后，如果页面仍停留在当前会话或主视图为空，会自动打开新会话。如果你已经切到其他聊天，页面不会自动切换。

源会话正在执行或已有维护任务时，命令会像 `/compact` 一样拒绝开始。同一会话同时只能进行一次交接。

## 工作过程

1. 读取当前模型、标题、Workspace、工作目录、Agent Preset 和生成时间。
2. 用当前模型单独生成一次交接文档。这次请求不提供任何工具，模型直接输出 Markdown，和 `/compact` 的生成方式一致。生成内容不会写入当前会话的聊天记录。
3. 把文档写入临时目录：`<os.tmpdir()>/dsh-handoff-continue/<handoffId>/HANDOFF.md`。
4. 归档当前会话，并停止它的活动。归档不会删除历史。
5. 在同一 Workspace 或目录创建新会话，沿用 Agent Preset、模型和推理强度；当前会话有标题时，新会话使用相同标题。新会话不会继承当前会话的聊天记录。
6. 把交接文档原样写为新会话的第一条用户消息。有补充消息时，每条按原顺序单独显示，和正文一起交给 Agent 自动处理。没有补充消息时，新会话保留在侧栏，Agent 等你发送下一条消息才开始处理。

交接在正文写入聊天记录或整批消息交给 Agent 后完成。模型回复、工具调用和审批在新会话中继续进行。

## 补充消息

从开始生成到当前会话归档前，在当前会话中排队的用户文字消息会按原顺序转发到新会话。图片、非用户来源的消息和内部提醒不会转发。

## 交接指令来源

[HANDOFF_PROMPT.md](HANDOFF_PROMPT.md) 直接使用 Matt Pocock 的 [handoff skill](https://github.com/mattpocock/skills) 正文，没有改写。插件不依赖该 skill，运行时也不会调用它。

生成时，插件在原文后追加本轮会话事实、下一会话重点和输出要求。这些内容不在 Matt 的原 skill 中。

## 失败与恢复

生成、归档、创建会话、恢复配置或投递消息失败时，插件会停止处理，不会重试，错误记录在浏览器控制台。已经生成的 `HANDOFF.md` 会保留在临时目录；如果新会话已经创建，可以手动打开它。

进度和状态只保存在内存中。DSH 重启后不会恢复未完成的交接；刷新或关闭发起命令的页面后不会恢复进度，但后台交接会继续执行。

## 插件不做什么

- 不调用 Matt 的 `/handoff` Skill，不注册 `/handoff`，也不修改已有 Skill。
- 不复制会话事件日志、附件或凭据，不自动提交 Git，也不切换分支。
- 不提供永久删除会话的能力；当前会话只会被归档。
- 自动切换依赖 Web/Desktop 客户端和 `command/executed` 事件，不承诺支持 ACP 或无界面运行。
- 生成请求会读取当前会话上下文，但不会写回当前会话的聊天记录。
- 不显示进度或失败弹窗；失败信息写入浏览器控制台。

## 开发与测试

```sh
cd handoff-continue
npm test
npm pack --dry-run
```

测试使用 Node.js 内置测试运行器，覆盖文档读写、Host 事务顺序、交接文字生成、后台轮询和自动切换。真实安装、自动切换、图标与语言展示，以及交接消息进入新会话模型上下文，仍需在目标 DSH 版本中验证。

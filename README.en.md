# handoff-continue

English | [简体中文](README.md)

Continue a DeepSeek Harness (DSH) session in a fresh session of the same workspace. The plugin generates a handoff document, archives the current session, then opens a new session to carry on.

## Install

Requires DSH 0.3.x (`engines.dsh` is `^0.3.0-rc.2`) and the Web or Desktop client.

Add the plugin to a profile:

```sh
dsh plugin --profile web add github:Huangsir/dsh-handoff-continue
```

On Desktop, replace `web` with `desktop`. You can also install a local directory:

```sh
dsh plugin --profile web add /absolute/path/to/handoff-continue
```

To pin a version, append a tag to the GitHub address:

```sh
dsh plugin --profile web add github:Huangsir/dsh-handoff-continue#v0.1.5
```

Restart the DSH profile after installing. The plugin does not bundle `@deepseek-ai/*`; it uses the services DSH provides at runtime.

## Usage

In a session, type:

```text
/handoff-continue [focus of the next session]
```

The focus argument is optional. While the handoff file is being generated in the background, the icon at the start of the handoff command result spins in the source session. When the handoff finishes, the new session opens automatically if the page is still on the current session or the main view is empty. If you have switched to another chat, the page does not switch.

If the source session is running or already has a maintenance task, the command refuses to start, like `/compact`. Only one handoff can run per session at a time.

## How it works

1. Reads the current model, title, Workspace, working directory, Agent Preset and generation time.
2. Asks the current model for one handoff document in a separate request. The request exposes no tools; the model writes the Markdown as plain reply text, the same way `/compact` generates its summary. Nothing is written to the current session's chat history.
3. Writes the document to the temporary directory: `<os.tmpdir()>/dsh-handoff-continue/<handoffId>/HANDOFF.md`.
4. Archives the current session and stops its activity. Archiving does not delete history.
5. Creates a new session in the same Workspace or directory, keeping the Agent Preset, model and reasoning effort; if the current session has a title, the new session gets the same title. The new session does not inherit the current session's chat history.
6. Records the handoff document verbatim as the new session's first user message. If there are follow-up messages, each appears separately in its original order and the Agent starts processing them together with the handoff. With no follow-ups, the session stays in the sidebar and the Agent waits for your next message.

The handoff completes once the document is in the chat history or the Agent has accepted the full set of messages. Model replies, tool calls and approvals proceed in the new session.

## Follow-up messages

User text messages queued in the current session between the start of generation and the archive are forwarded to the new session in their original order. Images, messages not from the user, and internal reminders are not forwarded.

## Where the handoff instruction comes from

[HANDOFF_PROMPT.md](HANDOFF_PROMPT.md) is the body of Matt Pocock's [handoff skill](https://github.com/mattpocock/skills), used verbatim. The plugin does not depend on that skill and never invokes it at runtime.

At generation time the plugin appends to that text the session facts, the next-session focus and the output requirements. None of these are in Matt's original skill.

## Failures and recovery

If generation, archiving, session creation, configuration restore or message delivery fails, the plugin stops and does not retry; the error is written to the browser console. A `HANDOFF.md` that was already generated stays in the temporary directory; if the new session was already created, you can open it manually.

Progress and state live in memory only. An unfinished handoff is not restored after DSH restarts; refreshing or closing the page that issued the command does not restore progress, but the background handoff keeps running.

## What the plugin does not do

- Does not call Matt's `/handoff` skill, register `/handoff`, or modify existing skills.
- Does not copy session event logs, attachments or credentials, does not commit to Git, and does not switch branches.
- Does not permanently delete sessions; the current session is only archived.
- Automatic switching relies on the Web/Desktop client and the `command/executed` event; ACP or headless runs are not supported.
- The generation request reads the current session context but does not write to the current session's chat history.
- Shows no progress or failure popup; failures are written to the browser console.

## Development and tests

```sh
cd handoff-continue
npm test
npm pack --dry-run
```

Tests use Node.js's built-in test runner and cover document read/write, the Host transaction order, handoff text generation, background polling and automatic switching. Real installation, automatic switching, icon and locale display, and the handoff message reaching the new session's model context still need to be verified on the target DSH version.

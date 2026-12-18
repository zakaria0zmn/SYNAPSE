# SYNAPSE

SYNAPSE connects a supported AI conversation to development tools on your Windows or Linux machine. Ask the assistant to investigate a failing test, and it can inspect the existing checkout, make an authorized change, run the project’s tests, and return the results in the same conversation. The project, toolchain, and job records stay on the host; the client receives the results of the tool calls.

Start with the four-tool [local demo](docs/QUICK_START.md), or run the [SYNAPSE gateway](gateway/docs/GATEWAY_SETUP.md) against a development workspace you own. This repo includes the gateway source, Windows helper sources, and the generic hosted adapter. It does not include a live service, credentials, or an existing installation.

[Connect ChatGPT or Gemini](docs/HOSTED_CHAT_SETUP.md) · [Gateway setup](gateway/docs/GATEWAY_SETUP.md) · [Windows setup](gateway/docs/WINDOWS_PARITY.md) · [Linux setup](gateway/docs/LINUX_SETUP.md) · [Tool catalog](gateway/docs/TOOL_CATALOG.md) · [Local demo](docs/QUICK_START.md)

## What makes it different?

![Three ways to work on the same machine: drive the remote desktop, work in a remote shell or agent session, or call authorized local tools through a SYNAPSE-connected conversation](docs/assets/exhibition/access-modes.png)

| | Who operates the development tools? | Where the result appears |
| --- | --- | --- |
| Remote desktop | You operate the remote desktop through a screen, keyboard, and mouse. | The remote desktop |
| Remote CLI coding agent | You work with a coding agent in its own terminal session. | The coding agent’s session |
| SYNAPSE | The assistant you’re already chatting with invokes named, authorized tools against an existing checkout. | The same conversation |

## Example: Investigate a failing test

> “Fix the blank-label test. Keep my other edits.”

![Fictional workflow: ask in chat, inspect the local checkout, edit and run the tests, then return the saved job output and check the report artifact](docs/assets/exhibition/case-study.png)

With an authorized development profile, the assistant can inspect the worktree and read the relevant source before changing anything. After an approved edit, it can run the existing test command, inspect the outcome, and return a short explanation with the relevant output or artifact. If the connection drops during the run, it can check the original job instead of starting it again.

This is an illustrative workflow with fictional project data. Use the development gateway, not the local demo, to reproduce the workflow in your own authorized workspace.

## How it works

![The hosted adapter and direct MCP paths meet at the gateway](docs/assets/exhibition/section.png)

1. A supported client sends a named tool call with structured arguments.
2. The gateway validates the request and checks its permissions before selecting a local operation.
3. The operation runs with the gateway account’s OS permissions; the client receives the result.
4. For durable jobs, SQLite stores status, attempts, and output. A caller can look up the original job after a lost response. An interrupted job is not proof that an operation had no effects.

The gateway uses TypeScript, Bun, Hono, and the Model Context Protocol (MCP) SDK. A direct MCP client and a hosted adapter are separate integration paths. A hosted adapter can expose a different tool catalog from the gateway, and adding an operation to the gateway does not automatically make it available in a particular chat. [Architecture and trust boundaries](docs/ENGINEERING_NOTES.md)

### Access profiles

- **Lab:** Four deliberately small tools: ping, echo, and reading or incrementing a disposable counter. Start here. It doesn’t grant access to your actual checkout.
- **Workspace:** The gateway registers **51 tools** for scoped workspaces, including a read-only image tool. Workspace policy controls writes and command execution.
- **Owner:** The gateway registers **73 tools** for the owner profile, under the OS account it runs as. This is not an OS sandbox. Never use owner mode as a first-run or public-demo configuration.

The hosted adapter adds five normal entries to the 73 gateway descriptors. [All tool names and client differences](gateway/docs/TOOL_CATALOG.md). Repository access is not machine access. Local coding-agent delegation is an optional, separate capability: the gateway can route an authorized request to a configured CLI. Ordinary file, test, and artifact calls do not require a coding agent.

## Clients and verification

- **Regular ChatGPT with the Windows gateway:** Historical owner-only smoke tested file metadata and verified that an image preview rendered in the Windows and Android ChatGPT clients. This does not establish arbitrary browser or desktop interaction through ChatGPT.
- **Linux:** The same gateway runs local development commands with Bash or `/bin/sh`. See [Linux setup](gateway/docs/LINUX_SETUP.md) for scope, the first authenticated command, and an optional login service. See also the [connector preflight](gateway/docs/LINUX_CONNECTOR_QUALIFICATION.md) and [Firefox image handoff](gateway/docs/LINUX_IMAGES.md). Windows desktop capture and native visual workers are not ported.
- **Gemini:** Phase 11 verified all four lab tools and selected workspace tools on web. Android workspace checks were operator-reported. In [Phase 12](docs/PHASE12_GEMINI_QUALIFICATION.md), the operator saw text previews and image metadata on web and Android, but no inline image. Live Gemini owner-profile tools remain unqualified. See the [Phase 11 record](docs/GEMINI_COMPATIBILITY.md) for the original checks.
- **Existing coding-agent sessions:** An isolated read-only OpenCode status preview is in development. History, continuation, and interruption through regular ChatGPT are not qualified.

See [verification notes](docs/VERIFICATION.md) for test scope. The artwork explains the system; it is not execution evidence.

## Development and artwork

The gateway lives in `gateway/`; run its disposable HTTP lab and catalog check using the [gateway setup](gateway/docs/GATEWAY_SETUP.md). The separate source excerpts demonstrate diagnostic output, visual-operation policy, and image recognition. Run the offline excerpt tests with Node.js 24 or newer:

```sh
node --test tests/source-review.test.mjs
```

**Design credit: ksxc0.** [Blender sources and render instructions](docs/assets/exhibition/RENDERING.md)

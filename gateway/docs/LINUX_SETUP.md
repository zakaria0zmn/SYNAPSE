# Run SYNAPSE on Linux

Use the same Bun gateway on Linux, with the workspace profile and a Linux shell. The gateway talks to a same-machine MCP client over loopback. No Docker, elevated privileges, open firewall port, or tunnel is needed.

## Install and check the gateway

Open a terminal in the repository's `gateway/` directory. Install [Bun](https://bun.sh/docs/installation) for Linux (development baseline: 1.4.0). Have an ordinary user account and Bash or `/bin/sh` available. Git and ripgrep are optional unless you use Git or text-search tools; the gateway does not install them for you.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run src/cli.ts selftest
```

The self-test runs a disposable, authenticated four-tool HTTP lab. It does **not** start any shell commands on behalf of a client. Continue below when all six checks pass.

## Enable commands in one disposable workspace

Keep using `gateway/` as your terminal's working directory. Create an isolated config outside the Git checkout:

```sh
umask 077
state=$(mktemp -d)
cfg="$state/gateway.json"
bun run src/cli.ts init --config "$cfg" --profile workspace
```

In a text editor, open that new config. Leave the existing `host` as `127.0.0.1` and do not change the generated passphrase hash. For a fresh Linux config, the gateway defaults to Bash if it finds an executable at `/bin/bash` or `/usr/bin/bash`, otherwise `sh`. An existing config explicitly set to `powershell` is not converted. For this example, set `exec.shell` to `"sh"` (or use `"bash"` from a standard OS path). In `workspaces.scratch`, set both `"readOnly": false` and `"allowExec": true`. Do not replace the whole config with those snippets. The gateway otherwise rejects commands in its newly initialized, read-only scratch workspace. The disposable config and its database are separate from any existing project.

Allowing shell commands gives them **the ordinary OS permissions of the account running SYNAPSE**. The workspace rules check the request's initial working directory. They do not confine child processes to that directory, and granting shell execution can let a client read or write files the account can access outside the workspace. Use a dedicated non-root account or another OS-level sandbox if you need a stronger boundary. Do not give this grant to an untrusted client.

```sh
bun run src/cli.ts serve --config "$cfg" --config-only
```

Leave this terminal open. In a private second terminal, set `cfg` to the **same absolute path** (not a fresh `mktemp` path) and mint one short-lived grant:

```sh
bun run src/cli.ts token mint --config "$cfg" --config-only --label linux-smoke --scopes bridge.read,bridge.exec --days 1
```

The output contains the bearer token once and a separate grant ID. Store the token directly in your local MCP client's protected authorization field, never in a command line, URL, log, or Git-tracked configuration. Configure the client for **Streamable HTTP**, endpoint `http://127.0.0.1:8787/mcp`, bearer authorization. Use your chosen port instead if you changed both the config's port and public URL. A request without a token should be refused.

## First authenticated command

Check `bridge_info` for workspace mode and a `scratch` workspace. Then call `exec` with these arguments:

```json
{
  "workspace": "scratch",
  "command": "printf '%s\\n' 'SYNAPSE Linux OK'",
  "wait_ms": 5000
}
```

Expect exit code `0` and `SYNAPSE Linux OK`. If the job is still running, use `job_get` with its returned `job_id` and `since_seq` set to the original response's `next_seq` to fetch new output. Do not repeat the command because its response has not arrived. For real commands, set a unique `idempotency_key` for each intended execution and reuse it only if retrying that execution.

When finished, revoke the **nonsecret grant ID** while keeping the config path explicit:

```sh
bun run src/cli.ts token revoke GRANT_ID --config "$cfg" --config-only
```

Press Ctrl+C in the server terminal. Stopping the listener alone does not revoke a credential. Before removing any remaining files, verify `state` is the directory you just created and that you don't need its job history.

## What carries over

- The loopback HTTP gateway, workspace permissions, scoped MCP authentication, and durable command jobs are distinct from a particular hosted ChatGPT or Gemini integration.
- On Linux, `proc_list` requires procps `ps` and reports only processes owned by the gateway's effective user, without command-line arguments. `proc_kill` remains Windows-only. Use `job_cancel` for a tracked Linux job, not as a general process-management command. Cancellation does not undo work already done, and is not a cleanup guarantee for processes that detach from the job's process group.
- Linux shell commands and their tools must be installed in the gateway account's environment. For example, use `sh` or Bash commands, not PowerShell syntax. Coding-agent delegation is separate and needs an explicitly configured CLI.
- Windows Graphics Capture, native desktop automation, Windows launcher helpers, and Windows managed browser workers are not Linux features. Reading a compatible image file is not screen capture, and a client’s tool menu may list some Windows-specific descriptors even where their runtime is unavailable.
- A hosted chat cannot reach a local `127.0.0.1` endpoint on your machine. Client integration is separate from the Linux port; no remote connector is configured by this guide.

### Linux job cleanup limits

Cancellation and timeout signal only the tracked job group while the original Linux group leader's kernel identity can be verified. If the leader already disappeared, the gateway ends its output collection without guessing which group to signal. Background processes can outlive a successful command, especially after redirecting their streams; deliberately detached processes and abrupt gateway death are not covered. Cancellation cannot undo filesystem or other side effects. Use your OS or service manager if you need stronger lifetime guarantees.

[Optional systemd user service](LINUX_SERVICE.md) · [Regular ChatGPT preflight](LINUX_CONNECTOR_QUALIFICATION.md) · [Firefox image handoff](LINUX_IMAGES.md) · [Full gateway guide](GATEWAY_SETUP.md) · [Tool names and scopes](TOOL_CATALOG.md) · [Verification scope](../../docs/VERIFICATION.md)

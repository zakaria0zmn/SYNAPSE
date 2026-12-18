# Run the actual gateway locally

These commands exercise the TypeScript/Bun gateway, not the separate Node.js stdio demo. Run them from the directory containing `bun.lock` and `src/cli.ts`. Run the gateway under an ordinary [Windows](WINDOWS_PARITY.md) or [Linux](LINUX_SETUP.md) user account. The restricted smoke uses loopback HTTP, Bun's SQLite library and a disposable directory; it doesn't need a Windows service, Docker, a paid account, a tunnel, a browser or a connected AI client.

## First successful operation

1. Install [Bun](https://bun.sh/docs/installation) (development baseline: 1.4.0). Git is optional if you download the public source ZIP and extract it. Open a terminal in the gateway source directory.
2. Run:

   ```sh
   bun --version
   bun install --frozen-lockfile --ignore-scripts
   bun run src/cli.ts selftest
   ```

   The first install needs access to the package registry unless the exact dependencies are cached. Do not regenerate the lockfile to get past an installation error.

3. Check the output for **PASS** on gateway health, MCP initialize, four-tool discovery, ping, counter increment and rejection of unauthenticated MCP. Exit code 0 means the checks passed. This is a real HTTP listener on an OS-assigned loopback port, not a mocked protocol response. It starts, exercises and shuts down in one command. Its credential and database are temporary. No persistent configuration is required.

## Keep a restricted lab running

Choose a new configuration directory, separate from existing gateways and project data. From the same checkout:

```sh
bun run src/cli.ts init --config ./local-lab/gateway.json
bun run src/cli.ts doctor --config ./local-lab/gateway.json --config-only
bun run src/cli.ts serve --config ./local-lab/gateway.json --config-only
```

The new file selects lab mode; omitting `--lab` on `serve` doesn't broaden its authority. The named scratch workspace starts read-only with command execution disabled. No provider accounts are discovered. Setup `doctor` **may initialize the selected lab database**; read its individual checks rather than treating exit code 0 as an end-to-end connection result. A tunnel is not required for local testing. The health URL is `http://127.0.0.1:8787/health`; this endpoint is not proof of authentication.

`--config-only` prevents gateway environment overrides for these invocations. Keep the lab's JSON and its adjacent `data/` directory private and out of Git. Ctrl+C stops the listener; join the next run to the same lab only if you want to reuse its counter and grant state. Never point a first run at a deployed database or live config.

## Connect a local client

Use an MCP client that supports **Streamable HTTP** and accepts a bearer token through a protected secret field. The endpoint is `http://127.0.0.1:8787/mcp`. From a private, non-recorded terminal, mint a short-lived test grant for this lab only:

```sh
bun run src/cli.ts token mint --config ./local-lab/gateway.json --config-only --label local-lab --scopes bridge.read --days 1
```

Minting prints a secret once. Put it only in your client’s secret store, not in chat, a shared terminal log, a URL, a command-line argument, or source control. Keep the nonsecret grant ID for revocation. A read-only grant is enough for `ping` and `get_counter`, not for `increment_counter`. Use the client to discover the lab tools and call `ping`; look for `pong`. Your local client must be running on the same machine for that loopback URL to work. A hosted chat cannot reach it directly. Hosted client adapter deployment and provider setup are separate, not part of this check.

To end access, disconnect the client, revoke its grant and stop the server. Replace `GRANT_ID` with the **ID**, not the secret:

```sh
bun run src/cli.ts token revoke GRANT_ID --config ./local-lab/gateway.json --config-only
```

After revocation, authorization with the same token should be rejected. Stopping the process alone does not revoke a grant.

## Pick the right profile

| Fresh configuration | Authority |
|---|---|
| `init` (or `--profile lab`) | Four synthetic operations only. No project tools. Safe first run. |
| `init --profile workspace` | Named workspace paths and explicit policies. The new scratch workspace is read-only with execution disabled. Review each tool and OS boundary before enabling writes/commands. |
| `init --profile owner` | The OS account’s ordinary authority, including absolute paths, not a sandbox. Only use it for an owner-controlled deployment. |

Use a **new directory** for each profile; multiple config files next to the same `data/` share state. A new passphrase is generated securely and hashed. The default initializer doesn’t print it. If your integration needs interactive owner approval, initialize a **new** configuration with `--show-passphrase` in a private interactive terminal and put the displayed value directly in your password manager. Do not use `--force` as a troubleshooting shortcut; it is not a credential-revocation procedure.

## Troubleshooting

- **Already exists:** choose another empty directory rather than overwriting an existing config.
- **Port in use:** stop your own test listener, or set a consistent unused loopback port in the lab’s `port` and `publicUrl` before startup. Never stop an unrelated process.
- **Unauthorized/forbidden:** verify the client URL, token expiry, grant scope and which lab DB issued the grant. Do not grant owner access to fix a read-only lab configuration.
- **Wrong tool list:** stop. Confirm the configured endpoint, `lab: true`, and that the server is using `--config-only`. A successful MCP connection is not proof you connected to the right gateway.
- **Windows-specific tools:** a passing local lab doesn't establish Windows desktop capture, agent availability or a hosted ChatGPT/Gemini session. Check the main README's qualification notes.

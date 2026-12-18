# Set up SYNAPSE on your own Windows PC

The gateway runs on your PC, under **your Windows account**. The four-tool lab proves that the protocol works. It is not the full installation. To use a repository, select the workspace profile. To reproduce the full Windows gateway catalog, select the owner profile. The hosted ChatGPT adapter is an optional second component.

| What you run | What to expect |
| --- | --- |
| HTTP lab or standalone stdio demo | Four synthetic tools, not access to your files. |
| Workspace gateway | 51 registered tools, including `workspace_image_read`. Files are relative to named workspaces; most users should start here. |
| Owner gateway | 73 registered tools: 50 shared with the workspace profile and 23 owner-only tools for Git, PDFs, goals, workflows and visual sessions. |
| Private hosted owner adapter | 73 gateway descriptors plus 5 adapter descriptors by default (78). Adapter feature switches and the client's rendering support affect which can be used. The optional legacy file flag can add an extra descriptor; it is not needed for normal setup. |

Tool registration, authorization, and machine prerequisites are separate. A read-only token can discover a broader catalog without being allowed to execute a write. See [the tool catalog](TOOL_CATALOG.md) for every name. The counts describe registered interfaces, not 78 operations verified on your PC.

## Start a real gateway

Complete [the local installation and loopback self-test](GATEWAY_SETUP.md). Everything below runs from the gateway source directory with Bun in your PATH. Run **one** of these PowerShell examples, not both. Neither starts a background task or opens a network listener.

**Workspace (recommended):** use this for one or more project directories.

```powershell
$cfg = Join-Path $env:LOCALAPPDATA 'SYNAPSE\work\gateway.json'
bun run src/cli.ts init --config "$cfg" --profile workspace
```

With the server stopped, edit the new config and add this entry alongside `scratch` in `workspaces`, replacing the path with a directory you own. Leave the generated passphrase hash in place. Windows accepts forward slashes here.

```json
"project": { "path": "C:/Projects/my-project", "readOnly": true, "allowExec": false }
```

If you need to edit that project, set its `readOnly` to `false` and grant `bridge.write` to the client. Only enable `allowExec` if you intend to run trusted local commands; even in workspace mode, child processes have your ordinary OS permissions. Use a separate standard-user Windows account for stronger isolation.

**Owner (full catalog):** choose this only for your own, trusted client. Do not use it to give multiple people independent access to the same machine.

```powershell
$cfg = Join-Path $env:LOCALAPPDATA 'SYNAPSE\owner\gateway.json'
bun run src/cli.ts init --config "$cfg" --profile owner
```

Owner mode accepts absolute file paths and is **not constrained by a named workspace's read-only or command settings**. It does not grant administrator privileges. If you need interactive dashboard/OAuth consent, add `--show-passphrase` to the original `init` command in your private interactive terminal and save it in your password manager. You do not need the dashboard passphrase for the local token route below.

For either profile, leave `host` at `127.0.0.1`. The production gateway and the test lab both default to port 8787; stop only your own lab first, or change this new profile’s port and public URL together. Keep the config directory and its SQLite database private.

```powershell
bun run src/cli.ts serve --config "$cfg" --config-only
```

Leave that terminal open. In a second terminal in the gateway source directory, set `$cfg` to the **same path** and run:

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8787/health
bun run src/cli.ts token mint --config "$cfg" --config-only --label local-review --scopes bridge.read --days 1
```

For a regular gateway the health response should contain `ok: true` and `lab: false`. This is not proof of authentication. If you chose a different port, use it here and in the local client. The mint command displays a one-time credential. Store it directly in the local MCP client's protected bearer-token field (not a shell argument, URL or repo file); retain the separate, nonsecret grant ID. Configure the client's Streamable HTTP endpoint as `http://127.0.0.1:8787/mcp` or the port you chose.

1. Ask the client to discover the tools and call `bridge_info`. Check that `access_profile` matches your choice.
2. Make a small file named `check.txt` yourself in the chosen scratch/project directory. Ask for one `fs_stat` on that file without reading it; compare the size to Explorer. In workspace mode, use the named workspace and relative path. In owner mode, give the file’s absolute path. No file upload is needed.
3. When you need more, issue a distinct short-lived token with only the additional scopes you intend to authorize. `bridge.write` changes files; `bridge.exec` starts or controls commands; `bridge.agent` runs configured coding agents. Do not grant all four scopes just to troubleshoot access. Use `token revoke GRANT_ID --config "$cfg" --config-only` to stop a grant from working.

No Windows startup task is installed. The listener stops when the process exits. If a client loses a response to a job, check its existing idempotency key/job ID before retrying. Do not mint a second token or start a second gateway as a workaround for an interrupted job.

## Local tools and prerequisites

- **Search:** install ripgrep (`rg.exe`) and make it available on the gateway account’s PATH for `grep` and streaming text searches. Run `rg --version` in the same Windows session.
- **Git:** install Git for Windows and make it available to the gateway account. Point owner-only Git tools at your own checkout.
- **PowerShell/commands:** the generated config selects Windows PowerShell. A workspace must permit execution; `bridge.exec` still applies. `exec` returns a durable job ID; use `job_get` for the result.
- **Coding agents:** install and configure the desired CLI under the same Windows account. Define its executable, argument array (with `{prompt}` as a single placeholder) and timeout under `agents` in the private JSON. Confirm with `agent_list` before attempting `agent_run`. Empty is normal on first install. The project does not supply accounts or subscriptions.
- **Visuals:** image-file inspection and rendering in a client are distinct from interactive control of the Windows desktop. A registered visual-session tool is not an unrestricted mouse/keyboard tool. The four Rust helper crates under `native/` are source, not preinstalled Windows executables. Gated capture routines validate the identity of the expected helper build; simply compiling or renaming an executable does not activate a new public MCP tool. Windows capture, browser workers, image-card rendering and agent-provider behavior need separate checks on the actual machine and client.

## Build the optional Windows helpers

Use a current stable **x64 Windows MSVC Rust toolchain** and the Microsoft C++ build tools with a matching Windows SDK. From the gateway directory, build against the checked-in crate locks:

```powershell
cargo build --locked --release --manifest-path native/visual-create-pin/Cargo.toml
cargo build --locked --release --manifest-path native/visual-launcher/Cargo.toml
cargo build --locked --release --manifest-path native/visual-scanner/Cargo.toml
cargo build --locked --release --manifest-path native/visual-desktop/Cargo.toml --features owned-lifecycle,owned-png,owned-invoke
```

The expected crate outputs go under each crate’s `target/release/` directory unless you override Cargo’s target directory. The first is a library; the launcher and scanner build their corresponding executables; the desktop crate builds the explicitly enabled owned-window development helpers. These commands are based on the shipped manifests and feature definitions. They were not used to qualify new Windows native binaries for this release.

**A local build is not a qualified helper.** Runtime identity pins and owner/session checks still apply. Do not replace a pinned binary or change verification to make an unqualified build load. This source release does not install the author’s qualified helper binaries, managed browser runtime/profile, or coding-agent providers. Browser interaction, desktop capture, and hosted image rendering need their own supported runtime and acceptance checks. Basic workspace and owner tools do not need these development helpers.

## Regular ChatGPT from another device

This is different from giving a local MCP client a loopback URL. A hosted client cannot connect to your laptop’s `127.0.0.1`. To use the owner adapter, you need your own private Site with trusted platform sign-in, its project binding, a privately managed HTTPS route to your gateway, and your own new gateway grant. A public repository does not give anyone the author’s Site, computer, or service credentials.

1. Keep the gateway bound to loopback. If you already operate an authorized TLS tunnel or equivalent authenticated gateway path, point its origin at this private listener and set the gateway’s `publicUrl` to your own stable HTTPS origin. Do not open a router port or bind to every interface just to pass a test. A public HTTPS hostname alone is not authorization. With a non-loopback HTTPS `publicUrl` in your private config, `bun run src/cli.ts doctor --connection --json --config "$cfg" --config-only` can report `local_healthy`. With the local-only default it instead reports `public_url_local` by design; use the earlier lab/client checks rather than changing your configuration just to silence this.
2. The adapter calls the versioned gateway HTTP tool API, not arbitrary URLs. From the gateway source directory run `bun run scripts/verify-public-setup.mjs` to exercise its actual compiled code against a disposable Windows or local gateway. The test supplies a fictional owner identity locally; it does not test real service authentication or an Internet route.
3. Use a private, owner-only Site on an account that supports hosting this adapter. Obtain its real binding from the hosting service; never fabricate one or copy another person's binding. The adapter build expects that private binding at `site-owner/.openai/hosting.json`, not in Git. From the gateway source directory, `node site-owner/build.mjs --worker-only` builds generic Worker JavaScript without a provider binding or deployment. With your own private binding in place, use `node site-owner/build.mjs` to build the complete site artifact. Keep the binding and compiled output private. A partial build is not deployable. Use the host's supported publishing flow for that same private project.
4. In the Site’s **server-side** configuration, set `OWNER_EMAIL` to your signed-in identity, `BRIDGE_URL` to your own HTTPS origin (no secrets, query or fragment), and `BRIDGE_TOKEN` in protected secret storage. Keep `BRIDGE_ENABLED` off during setup. The Worker expects a host-authenticated user identity; deploying it behind a raw proxy which accepts identity headers supplied by callers is not equivalent. Leave file/fixture feature switches off unless you specifically need and verify them.
5. After checking private visibility and your endpoint, enable `BRIDGE_ENABLED=true` and apply the settings using your host's deployment flow. Start with a read-only grant. From regular ChatGPT, select your private connector and repeat `bridge_info` and the single disposable `fs_stat` test above. A populated static tool menu does **not** prove the gateway is reachable or that authorization works. Stop and fix any identity, grant, or network mismatch before adding more scopes.

If private Site hosting or a compatible client is unavailable, the local MCP route still works; that is not a hosted ChatGPT acceptance pass. Do not disable authentication to make a client connect.

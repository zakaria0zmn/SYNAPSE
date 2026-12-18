# Connect SYNAPSE to ChatGPT or Gemini

These are two different connections to the Bun gateway on your own computer. The [local stdio demo](QUICK_START.md) cannot connect to hosted chats.

| Client | Where you connect it | Credential |
| --- | --- | --- |
| ChatGPT | Your private Site-hosted SYNAPSE plugin | Short-lived gateway grant in the Site's server-side secret storage |
| Gemini | A custom connected app pointing directly to the gateway's HTTPS `/mcp` endpoint | OAuth consent on your gateway's own page |

## Before connecting

1. Run the [gateway install and local self-test](../gateway/docs/GATEWAY_SETUP.md#first-successful-operation). Work from `gateway/` and run as a standard user.
2. Create a fresh, private config directory outside the repo for each client. Replace `PATH_TO_NEW_CONFIG` in these commands with a new absolute path ending in `gateway.json`.

   ```sh
   bun run src/cli.ts init --config "PATH_TO_NEW_CONFIG" --profile workspace
   ```

   **For Gemini**, add `--show-passphrase` to the initial command in a private interactive terminal and save the displayed passphrase in your password manager. Use `--profile lab` instead of `--profile workspace` if you only want to test a disposable counter and ping. For the file check below, use **workspace**: its default `scratch` workspace is read-only and disables commands. Keep it that way until the first check passes.
3. Keep `host` set to `127.0.0.1`. Configure an authorized HTTPS route to **only** that listener and forward only the paths the client needs, and set `publicUrl` in the config to your own HTTPS **origin**, such as `https://synapse.example.com`, without `/mcp`, a query, or credentials. Do not expose the dashboard or unrelated API routes, and don't open a router port to get online. The default local port is `8787`; two gateways need separate local ports, origins, and state directories.
4. Start the gateway and leave it running:

   ```sh
   bun run src/cli.ts serve --config "PATH_TO_NEW_CONFIG" --config-only
   ```

## ChatGPT: private Site plugin

1. Follow the [SYNAPSE private adapter setup](../gateway/docs/WINDOWS_PARITY.md#regular-chatgpt-from-another-device) to build the bundled adapter with your own private Site binding. Use a Site that provides authenticated owner identity. In its server-side settings, set `OWNER_EMAIL` to your signed-in identity, `BRIDGE_URL` to your gateway's **HTTPS origin** (without `/mcp`), and `BRIDGE_TOKEN` to a fresh short-lived grant with `bridge.read`. The file check uses the adapter's `POST /api/v1/tools/<name>` route; it does not need public access to the dashboard. Mint the grant from `gateway/` in a private terminal and keep its nonsecret grant ID for revocation:

   ```sh
   bun run src/cli.ts token mint --config "PATH_TO_NEW_CONFIG" --config-only --label chatgpt --scopes bridge.read --days 1
   ```

   Store the grant in protected server-side storage only. Don't paste it into chat or Git.
2. Verify the Site is private and restricted to you. Enable `BRIDGE_ENABLED=true` and publish using the supported flow for your own Site. Select **Install** on the Site's plugin card and complete connection if prompted. For a previously created plugin, look under **Plugins → Personal → Created by you**. [Site creation](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites) and plugin use depend on your plan and workspace permissions. The [official Site plugin instructions](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites) explain publishing and installation.
3. In ChatGPT, type `@` and select your installed plugin. Try the [first file check](#first-workspace-file-check). Don't treat a populated tool list as a successful gateway connection.

This is the Site adapter route used in [recorded ChatGPT verification](VERIFICATION.md#metadata-smoke). ChatGPT's [direct custom MCP connection](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) is a different feature and was not the route qualified there. Windows and Android image display was checked separately; that does not qualify remote desktop or browser control.

## Gemini: direct MCP over OAuth

1. Use the separate OAuth-enabled gateway you prepared [above](#before-connecting). The HTTPS route must pass `/mcp`, `/.well-known/` and `/oauth/` to that gateway. An unauthenticated request to `/mcp` should return `401`, not an HTML interstitial. A health response alone does not prove authentication.
2. On [Gemini web](https://gemini.google.com/), open **Settings → Connected Apps** (some accounts show **Personal Intelligence → Connected Apps**). Under **Custom apps**, add a custom app and enter your HTTPS URL **with `/mcp`**, for example `https://synapse.example.com/mcp`. Leave optional client credentials empty: SYNAPSE supports automatic OAuth client registration. Google's [custom app instructions](https://support.google.com/gemini/answer/17209137?hl=en) currently list a personal Google Account, age 18+, US availability, English, and History enabled. Set up on web; a connected app can then be used on supported web and mobile surfaces.
3. Continue to the consent page on **your own gateway origin**. Confirm the app and requested scopes before entering the gateway passphrase there. The consent page does not let you narrow the requested scopes; start with the lab or a read-only, execution-disabled scratch workspace, and cancel if you don't want the displayed grant. A read-only workspace limits project file changes, not every tool's effects. There is no Site token or Worker in this flow.
4. In a new Gemini chat, type `@` and choose the connected app (it may display as **Local Bridge**). If asked, approve the read-only check. For the lab, ask it to call `ping` once and report `pong`. For a workspace, try the [first file check](#first-workspace-file-check).

[Phase 11](GEMINI_COMPATIBILITY.md) records Gemini web calls on the lab and selected workspace tools, and operator-reported Android workspace results. For a read-only example using a text file or image, see [Phase 12: workspace previews](PHASE12_GEMINI_QUALIFICATION.md). The operator saw text and image metadata, not an inline image; live owner-profile operation was not established. If Gemini reuses a stale registration after you recreate the gateway database, remove and re-add the custom app rather than changing its authentication.

## First workspace file check

Create a small, non-sensitive `check.txt` yourself in `workspaces.scratch.path` from the private config. Compare the file's byte size in your file manager with what the chat returns. Select the app with `@` for each of these prompts:

> Call `bridge_info` once and tell me which access profile it reports.

> Call `fs_stat` once in workspace `scratch` for `check.txt`. Report its size in bytes. Do not read or change the file.

Expect `workspace` and the matching byte count. If the profile or file differs, stop and check the app, origin, and workspace. When you later authorize changes, use only the needed workspace policy and scopes; shell commands run with the gateway account's OS permissions, not inside a filesystem sandbox. If a write or job loses its response, check the outcome before retrying; reuse the same idempotency key for a job and check `job_get`. Client confirmation prompts are not a substitute for server permissions.

## Disconnect and revoke

- **ChatGPT:** Disconnect the plugin, disable the bridge in the Site if you're done, and run `bun run src/cli.ts token revoke GRANT_ID --config "PATH_TO_NEW_CONFIG" --config-only` from `gateway/`. `GRANT_ID` is the saved ID, not the secret.
- **Gemini:** Remove or disconnect the custom app and revoke the gateway's OAuth grant too. Disconnect did not send a revocation request in the Phase 11 trial. On a **dedicated disposable gateway only**, `bun run src/cli.ts token revoke-all --config "PATH_TO_NEW_CONFIG" --config-only` revokes all grants for that database, not just Gemini. Do not run it against a shared or live gateway to remove one client.

Stop the listener and close its HTTPS route when you're done. Stopping alone doesn't revoke access.

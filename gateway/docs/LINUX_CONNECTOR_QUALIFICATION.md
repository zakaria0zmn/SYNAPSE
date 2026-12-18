# Linux connector qualification

The Linux gateway can run shell commands through the real authenticated local MCP service. This procedure separately tests the adapter that regular ChatGPT would call. It does not publish a Site, connect a ChatGPT account, install a tunnel, or grant any remote access.

## Run the offline preflight

From `gateway/` on Linux, after `bun install --frozen-lockfile --ignore-scripts`:

```sh
bun run scripts/verify-public-setup.mjs --linux-probe
```

The check creates a private disposable gateway config, starts a loopback listener on a free port, and gives it one toy text file. It assembles the same underlying Worker code as the hosted adapter. A test-only wrapper advertises exactly one action, `linux_command_probe`, with an empty argument schema; attempted generic tools and caller-supplied arguments are rejected. It never forwards an arbitrary tool name, shell string, filesystem path, or network destination.

That action checks the toy file's metadata and obtains a receipt for a single fixed POSIX `printf` job. The gateway independently checks the grant. The test verifies:

- A missing or wrong owner identity is rejected without contacting the gateway.
- A read-only grant can see metadata but cannot run the command.
- The action returns only a marker, byte count, exit code, nonsecret job ID, and deduplication result. Repeating the action returns the same job ID.
- Revocation prevents a subsequent call. The process shuts down and the disposable state is removed.

The gateway, SQLite state, scope checks and tool results are real. Site identity headers and HTTPS transport are simulated in-process; the only outbound requests go to the test's own loopback gateway. The operating system setup and native visual tools are outside this test. The wrapper is a development fixture, not a published plugin or a deployment script.

## What an eventual hosted check requires

Use a **new** private owner-only test registration and a fresh non-root Linux runner or isolated user with no personal files, unrelated services or live gateway credentials. Keep the general-purpose production connector unchanged. A hosted test should not publish the generic gateway's `/mcp`, `/api`, dashboard or owner catalog to the Internet.

1. First verify that the account can select the intended owner-only plugin in a fresh **regular ChatGPT** conversation, not a Dot or Codex session. Keep execution disabled until the binding is verified. Site identity must come from trusted hosting ingress; never accept a client-supplied identity header on an untrusted route.
2. Confirm a supported authenticated HTTPS path from the hosted Site Worker to only the disposable fixture. Expose a fixture ingress which validates the same exact method, body and operation allowlist independently of the Site, rather than pointing a tunnel at the general gateway. Keep the full gateway on loopback and its generic bearer inaccessible outside the fixture host. Use a fresh expiring test credential for fixture ingress in protected server-side storage.
3. Confirm the fixture action shows the expected marker and metadata count, reports exit code 0, and sends the same job ID for a retry. Match the response to the disposable runner's receipt; a nonempty tool menu, health page, or static probe is not end-to-end evidence.
4. Revoke the test grant, verify that the same action is then denied, deactivate the temporary connector/route, and stop only the disposable runner. Preserve only sanitized receipts and the exact source revision.

Regular ChatGPT's [custom external MCP setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) is documented for eligible Business and Enterprise/Edu workspaces. The [private Sites tunnel capability](https://help.openai.com/en/articles/20001606-connecting-chatgpt-sites-to-private-services-with-tunnels) is rolling out to eligible Enterprise workspaces. A personal account's ability to run its own Sites app does not provide a private route into a local Linux host. If no approved fixture ingress exists, keep the offline result and mark live regular-ChatGPT acceptance unverified; do not replace an existing Windows connector to get a Linux result.

[Linux setup](LINUX_SETUP.md) · [Full gateway setup](GATEWAY_SETUP.md)

# SYNAPSE restricted lab: Quick Start

Start here if you want to try the tool-call path without providing a credential, opening a port, or giving an assistant access to your projects. This lab reproduces the four operations from the gateway’s lab profile in a smaller, local stdio runner. See [Gateway setup](../gateway/docs/GATEWAY_SETUP.md) for the TypeScript/Bun service. It is not the deployable gateway, and it does not connect a hosted conversation to your machine.

## Requirements

- Node.js 24 or newer. Git is needed only if you get the source through a clone. There are no package dependencies, install scripts, build steps, or administrator privileges.
- The commands are tested in a clean Linux directory with Node.js 24.24.0. The Windows and macOS variants use the same Node API but have not been physically qualified.
- If you receive the ZIP, extract it and open a terminal in the `SYNAPSE` directory. Otherwise clone this public repository:

```sh
git clone https://github.com/zakaria0zmn/SYNAPSE.git
cd SYNAPSE
```

## First success

From the root of this copy:

```sh
node --version
node lab/cli.mjs init --config lab.config.json
node lab/cli.mjs doctor --config lab.config.json
node lab/probe.mjs lab.config.json
```

The probe starts the lab as a short-lived child process, negotiates MCP, verifies the exact four-tool list, checks `ping` returns `pong`, and advances the disposable counter from 0 to 1. It closes the process and confirms a clean exit. No account, token, or network connection is needed. Run `node --test lab/lab.test.mjs` to also verify initialization and isolation rules.

## Use a local stdio client

A local MCP client that supports launching server processes can start it with command `node` and arguments `lab/cli.mjs`, `serve`, `--config`, `lab.config.json`. Use absolute executable, script, and configuration paths if that client does not set its working directory to the checkout. For example, this is the generic command-and-arguments configuration many clients accept; the enclosing settings key depends on the client:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/SYNAPSE/lab/cli.mjs", "serve", "--config", "/absolute/path/to/SYNAPSE/lab.config.json"]
}
```

The bundled probe and an independent client built with the official TypeScript MCP SDK 1.32.3 both negotiated stdio, discovered the four tools, and called the lab successfully on Linux. The example is a generic client configuration, not a claim that every desktop application accepts the same settings. Regular hosted ChatGPT and Gemini cannot attach to this process’s standard input and output; they use separately configured, authenticated network transports. Don’t open a tunnel to work around that distinction.

## Profiles, credentials, and shutdown

| Profile | Access |
| --- | --- |
| **This public lab** | `ping`, `echo`, and a synthetic session counter. No file tools, command execution, provider routes, port, or tokens. |
| **Workspace gateway (separate setup)** | The owner explicitly configures workspace bounds and whether writes and execution are allowed. Transport credentials remain in their supported protected stores. |
| **Owner gateway (separate setup)** | Tools use the gateway account’s OS permissions. Named workspaces are shortcuts, not a confinement boundary. Gateway source is included separately; no real credentials or live installation are included. |

Close or disconnect the stdio client to stop the public lab. Each session starts with a new zero counter and no data persists from its calls. Remove the lab entry from the client if you no longer want it to launch the process. There are no network grants to revoke. In a private network deployment, disabling the client/transport and revoking its scoped grant are separate actions; never put a private credential in a command line example, source file, or chat.

## Troubleshooting

- **Node is not found or too old:** Install Node.js 24 or newer, open a new terminal, and recheck `node --version`.
- **Config already exists:** The initializer refuses to overwrite a file. Keep it if it’s the same lab or choose a new filename. Never point this lab at an existing owner/workspace configuration.
- **Config missing / invalid:** Use the same exact path in all three commands. Re-run `doctor` after initializing a new lab file.
- **Client does not discover tools:** First run the local probe. Then use a stdio-capable client with absolute paths and check that it launches `serve`, not `doctor`.
- **Looking for an HTTPS URL:** This lab does not expose one. Use the tested local probe; hosted compatibility is a separate acceptance gate.

See the [official MCP stdio specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) for the process and message boundary.

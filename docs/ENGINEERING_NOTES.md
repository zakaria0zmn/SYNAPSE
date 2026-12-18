# Engineering notes

## What the gateway does

SYNAPSE lets a supported conversation work against an existing Windows development environment. A Git query can describe the actual worktree, including uncommitted changes. A build command uses that environment’s tools rather than a copy in a cloud runner. An artifact response can report a size or hash, or return just the requested content. Success depends on the client rendering or receiving the appropriate result, not merely on the gateway having produced it.

The [gateway source](../gateway/docs/GATEWAY_SETUP.md) runs the actual HTTP service. For a dependency-free source review, the repository also includes three focused excerpts: the [diagnostic summarizer](../src/projects/diagnostics.ts) preserves approximate parser semantics, the [visual-operation classification](../src/visual/classification.ts) distinguishes observation from changes that should not be repeated after an uncertain outcome, and the [image container checker](../src/visual/image-mime.ts) screens bytes separately from client rendering. The latter is a byte-level excerpt: it deliberately does not open files, resolve paths, or construct an MCP response.

## Architecture and trust boundaries

The hosted ChatGPT route has its own build-time tool catalog. A gateway capability is not automatically available from that route. The hosted adapter authorizes the caller and forwards an allowed request; the Windows gateway checks its own authorization and request schema. Direct MCP is a separate route, not evidence that a particular MCP client is qualified.

Commands run with the permissions of the Windows account running the gateway. Owner mode is not operating-system isolation. Named workspaces are shortcuts in owner mode, not confinement. Repository access and access to the laptop are separate. No deployed endpoint or gateway credential is included here. Receipt sizes, image integrity and test revisions are not a live availability signal.

## Recovery under uncertainty

One operation can have several attempts. A job ID or an idempotency key identifies an existing operation, not authorization to submit a new one. Before dispatching a workflow command, the gateway records the job, step, attempt, and dispatch together in SQLite. After a restart, it can reuse a recorded completed result without repeating the work.

If a write may have reached its target before the reply disappeared, a timeout is not proof that it failed. The system checks the original operation and its evidence rather than issuing a fresh write. An interrupted status alone does not establish whether a process exited or a change took effect.

## What this edition excludes

The [stdio lab](QUICK_START.md) and [gateway](../gateway/docs/GATEWAY_SETUP.md) are separate entry points. The repository contains generic gateway and Worker source, not an installed gateway, compiled native helpers, provider accounts, deployment configuration, credentials, or live data.

[Back to SYNAPSE](../README.md)

# Recorded verification

These results describe the specific revisions and environments tested. Historical private results omit account, deployment, and fixture identifiers. No result here is an inventory of every working tool or a guarantee of a new deployment.

## Public lab clean run

On Linux with Node.js 24.24.0, a fresh directory with no inherited user configuration initialized the lab, passed diagnostics, negotiated MCP over local stdio, discovered exactly four tools, returned pong, advanced the synthetic counter, and stopped cleanly. Three lab checks and eight separate offline source tests passed. A separate client using the official TypeScript MCP SDK 1.32.3 negotiated stdio, called all four tools, and shut down cleanly. This is not physical Windows or macOS qualification.

## Metadata smoke

After the Phase 06 deployment, a regular ChatGPT tool call reported a fictional file’s size as **39 bytes**. It made one metadata call and did not read the file. The catalog listed **73 gateway tools and five Site entries**. A discovery count is not operational qualification of every entry.

## Windows image and client display

A Windows test window drew a four-color reference. Windows Graphics Capture produced **320 × 180** pixels; all **57,600** matched the reference. The adapter’s byte check and the display check were separate: the owner confirmed that regular ChatGPT actually displayed the four blocks on Windows and Android. A malformed request in an earlier Windows attempt returned no image. The successful check did not explain a different intermittent desktop capture failure. This was an image preview, not screen streaming.

## Isolated browser test

Exactly two disposable Chromium sessions navigated, completed observations, and closed with process and profile cleanup recorded in a sealed Windows diagnostic. It did not qualify interactive browser operation through hosted ChatGPT, a four- or eight-browser workload, or recovery of old cleanup holds.

## Development preview

An isolated read-only OpenCode status adapter was verified as a development preview. Regular ChatGPT status, history, continuation and interruption were not qualified.

## Gemini Web lab

A separate disposable four-tool integration exercised discovery, OAuth sign-in, a ping, echo, counter read and counter increment, and automatic token refresh. A local MCP test of a broader workspace catalog was not a hosted Gemini test. This lab did not cover native image rendering, mobile behavior, or live workspace and owner compatibility. A later [Phase 11 qualification](GEMINI_COMPATIBILITY.md) records selected live web workspace calls and operator-reported Android results separately. Client disconnect did not cause server-side revocation in the recorded test; revoke access at the gateway when ending a hosted test.

[Back to SYNAPSE](../README.md)

## Linux gateway command scope

An isolated Debian 13 x86-64 run with Bun 1.4.0 used the Linux gateway's CLI, SQLite database and authenticated HTTP/MCP endpoint. The [Linux guide's first command](../gateway/docs/LINUX_SETUP.md#first-authenticated-command) produced the expected output and exit code in the disposable workspace under both Bash 5.2 and `/bin/sh` (dash). The gateway rejected an unauthenticated request, an exec call without its required scope and an exec call targeting a read-only workspace. `job_get` returned the saved output, a retry using the same idempotency key returned the same job ID, and a revoked grant was rejected. The runner then stopped and removed its disposable state.

This check did not cover regular ChatGPT or Gemini on a Linux host, other Linux distributions or architectures, or Windows desktop or browser helpers.

## Source release checks

In a disposable Linux environment the gateway passed typechecking, the real six-check HTTP/MCP lab smoke, and 55 selected gateway tests. Two Windows-specific tests were intentionally skipped there. A separate native Windows run on the screened base confirmed the six-check HTTP/MCP lab and three direct catalog counts; that alone does not qualify every Windows tool. The unchanged public stdio lab and offline review tests passed separately.

The [generic Worker setup verifier](../gateway/docs/WINDOWS_PARITY.md) used a real disposable workspace gateway and scoped grant to read a fictional file’s metadata via the assembled Worker. It rejected missing and incorrect identity, refused execution while the bridge was disabled, and rejected the same grant after revocation. Site identity and HTTPS routing were simulated locally; this is not a live ChatGPT or Gemini deployment test.

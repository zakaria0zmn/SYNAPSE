#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig, writeDefaultConfig, configPath, ALL_SCOPES, generatePassphrase, type BridgeConfig } from "./config.ts";
import type { AuthAuditEvent } from "./auth/types.ts";
import type { Database } from "bun:sqlite";
import { openDb, appendAudit, InitializedGatewayCloseUnconfirmed } from "./db.ts";
import { JobEngine } from "./jobs/engine.ts";
import { createAuthService } from "./auth/service.ts";
import { buildRegistry, executeTool } from "./tools/index.ts";
import { shutdownSearches } from "./tools/search.ts";
import { createApp } from "./http/app.ts";
import { WorkflowEngine } from "./workflows/engine.ts";
import { startVisualRuntime } from "./tools/visual.ts";
import { linuxShellPath } from "./util/exec-shell.ts";
import type { prepareLocalDeviceStartup } from "./devices/local-startup.ts";

const VERSION = "0.1.0";

function log(message: string, detail?: string): void {
  const line = `${new Date().toISOString()} ${message}${detail ? ` ${detail}` : ""}`;
  console.log(line);
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseFlags(argv: string[]): { flags: Map<string, string>; positional: string[] } {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split("=");
      if (inline !== undefined) flags.set(key!, inline);
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) flags.set(key!, argv[++i]!);
      else flags.set(key!, "true");
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printBanner(config: BridgeConfig, port: number): void {
  const lines = [
    "",
    `  Local Bridge ${VERSION}  ${config.lab ? "(lab mode)" : ""}`,
    `  listening   http://${config.host}:${port}`,
    `  public      ${config.publicUrl}`,
    `  mcp         ${config.publicUrl}/mcp`,
    `  dashboard   ${config.publicUrl}/dashboard`,
    `  workspaces  ${Object.keys(config.workspaces).join(", ") || "(none)"}`,
    "",
  ];
  console.log(lines.join("\n"));
}

function resolvedConfigPath(flags: Map<string, string>): string {
  return resolve(flags.get("config") ?? configPath());
}

function ownerStopPath(path: string): string {
  return path + ".owner-stopped";
}

type DisposableDeviceListener = Readonly<{
  origin: string; close: () => Promise<void>; releaseBoot: () => void;
}>;
type DisposableDeviceBoot = Readonly<{
  activate: (config: BridgeConfig) => DisposableDeviceListener; close: () => void;
}>;

type LocalDeviceStartup = ReturnType<typeof prepareLocalDeviceStartup>;

function localDeviceArguments(argv: string[]) {
  const known = ["--device-owner-review", "--device-review-sha256", "--device-gateway-tls-review", "--device-gateway-tls-sha256"];
  if (!argv.some(arg => known.some(flag => arg === flag || arg.startsWith(flag + "=")))) return undefined;
  const [configFlag, path, only, portFlag, port, reviewFlag, reviewPath, hashFlag, sha, tlsFlag, tlsPath, tlsShaFlag, tlsSha] = argv;
  const paired = argv.length === 13 && tlsFlag === known[2] && !!tlsPath &&
    tlsShaFlag === known[3] && !!tlsSha && /^[a-f0-9]{64}$/.test(tlsSha);
  if ((!paired && argv.length !== 9) || configFlag !== "--config" || only !== "--config-only" || portFlag !== "--port" ||
      !path || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path ||
      !/^(0|[1-9][0-9]{0,4})$/.test(port ?? "") || reviewFlag !== known[0] ||
      !reviewPath || hashFlag !== known[1] || !sha || !/^[a-f0-9]{64}$/.test(sha)) {
    throw Error("Local device startup requires explicit config-only, loopback port and independent review pin");
  }
  if (existsSync(new URL("../release-manifest.json", import.meta.url)) ||
      existsSync(new URL("../qualification-manifest.json", import.meta.url))) {
    throw Error("Local device startup remains unavailable in packaged releases");
  }
  return { reviewPath, sha, paired: paired ? { path: tlsPath, pin: tlsSha } : undefined };
}

async function cmdServe(argv: string[]): Promise<void> {
  const localArgs = localDeviceArguments(argv);
  const { flags, positional } = parseFlags(argv);
  const loopbackOnly = flags.has("loopback-only");
  if (loopbackOnly && (flags.get("loopback-only") !== "true" || flags.get("config-only") !== "true" ||
      !isAbsolute(flags.get("config") ?? "") || positional.length !== 0 ||
      [...flags.keys()].some(key => !["loopback-only", "config-only", "config"].includes(key)))) {
    throw new Error("Loopback-only startup needs --config-only and an explicit absolute config path");
  }
  const path = resolvedConfigPath(flags);
  let preparedFixture: DisposableDeviceBoot | undefined;
  if (flags.has("qualify-device-fixture")) {
    if (positional.length !== 0 || flags.size !== 4 || !flags.has("config") ||
        flags.get("config-only") !== "true" || !/^(0|[1-9][0-9]{0,4})$/.test(flags.get("port") ?? "")) {
      throw Error("Disposable device startup requires explicit qualification, config-only, config and port flags");
    }
    if (existsSync(new URL("../release-manifest.json", import.meta.url)) ||
        existsSync(new URL("../qualification-manifest.json", import.meta.url))) {
      throw Error("Disposable device startup is unavailable in packaged releases");
    }
    const research = new URL("../research/phase09/device-fixture-boot.ts", import.meta.url);
    if (!existsSync(research)) throw Error("Disposable device startup research entry is unavailable");
    const loader = await import(research.href) as {
      prepareDeviceFixtureBoot: (configPath: string, fixturePath: string) => DisposableDeviceBoot;
    };
    preparedFixture = loader.prepareDeviceFixtureBoot(path, flags.get("qualify-device-fixture")!);
  }
  let fixture: DisposableDeviceListener | undefined;
  let local: LocalDeviceStartup | undefined, holdUntilExit = false;
  try {
    let config: BridgeConfig;
    try {
      config = loadConfig(path, flags.has("config-only") ? {} : process.env);
    } catch (error) {
      // Service-manager diagnostics are shared with the journal. Do not emit malformed config text.
      if (loopbackOnly) throw new Error("Could not load loopback service configuration");
      throw error;
    }
    if (loopbackOnly) {
      const origin = URL.parse(config.publicUrl);
      const localOrigin = config.publicUrl === `http://127.0.0.1:${config.port}`;
      const httpsOrigin = origin?.protocol === "https:" && config.publicUrl === origin.origin;
      if (config.host !== "127.0.0.1" || !(localOrigin || httpsOrigin)) {
        throw new Error("Loopback service requires host 127.0.0.1 and a matching local HTTP or bare HTTPS origin");
      }
    }
    const latch = ownerStopPath(path);
    if (existsSync(latch)) {
      log("serve.latched", "Gateway stays stopped until owner-resume is run on this configuration.");
      return;
    }
    if (flags.has("lab")) config.lab = true;
    if (flags.has("port")) config.port = Number(flags.get("port"));
    // The boot descriptor and gateway config remain pinned during loadConfig.
    // Successful activation transfers the lease through normal gateway shutdown.
    fixture = preparedFixture?.activate(config);
    if (fixture) log("serve.device-fixture", fixture.origin);
    if (localArgs) {
      const loader = await import("./devices/local-startup.ts");
      local = loader.prepareLocalDeviceStartup(config, localArgs.reviewPath, localArgs.sha, localArgs.paired);
    }
    await startGateway(config, latch, fixture, local, loopbackOnly);
  } catch (error) {
    holdUntilExit = error instanceof DisposableGatewayCloseUnconfirmed || error instanceof InitializedGatewayCloseUnconfirmed;
    if (fixture) {
      await closeDeviceFixture(fixture);
      if (!(error instanceof DisposableGatewayCloseUnconfirmed)) releaseDeviceFixtureBoot(fixture);
    }
    throw error;
  } finally {
    preparedFixture?.close(); // No-op for an already transferred qualification lease.
    if (!holdUntilExit) local?.close(); // Transferred leases close with the live listeners.
  }
}

async function closeDeviceFixture(fixture: DisposableDeviceListener): Promise<void> {
  await fixture.close();
  log("serve.device-fixture.closed");
}

function releaseDeviceFixtureBoot(fixture: DisposableDeviceListener): void {
  fixture.releaseBoot();
  log("serve.device-fixture.boot-released");
}

class DisposableGatewayCloseUnconfirmed extends Error {
  constructor(cause: unknown) { super("Disposable gateway SQLite close was not confirmed", { cause }); }
}

function closeDisposableGatewayDb(db: Database) {
  try { db.close(true); } catch (error) { throw new DisposableGatewayCloseUnconfirmed(error); }
}

async function startGateway(config: BridgeConfig, latch: string, fixture?: DisposableDeviceListener,
    local?: LocalDeviceStartup, loopbackOnly = false): Promise<void> {
  // Reserve the actual listener before guarded recovery touches the database. A
  // conflicting foreground process must not make a user service re-adopt its jobs.
  const earlyListener = loopbackOnly ? Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    idleTimeout: 120,
    fetch: () => new Response("Gateway starting", { status: 503 }),
  }) : undefined;
  try {
    if (!local) mkdirSync(config.dataDir, { recursive: true });

    const db = openDb(config.dataDir, local ? { requireInitialized: true } : undefined);
    let ownsStartupDb = Boolean(local);
    try {
      await startGatewayWithDb(db, config, latch, fixture, local, () => { ownsStartupDb = false; }, earlyListener);
    } catch (error) {
      if (ownsStartupDb) closeDisposableGatewayDb(db);
      throw error;
    }
  } catch (error) {
    await earlyListener?.stop(true);
    throw error;
  }
}

async function startGatewayWithDb(db: Database, config: BridgeConfig, latch: string, fixture: DisposableDeviceListener | undefined,
    local: LocalDeviceStartup | undefined, handoffDb: () => void, earlyListener?: Bun.Server<undefined>): Promise<void> {
  const engine = new JobEngine(db, config, log, { deferStartupAdmission: true });
  const auth = createAuthService({
    db,
    publicUrl: config.publicUrl,
    ownerLabel: config.ownerLabel,
    ownerPassphrase: config.ownerPassphrase,
    scopes: ALL_SCOPES,
    audit: (event: AuthAuditEvent) =>
      appendAudit(db, {
        ts: Date.now(),
        subject: event.subject,
        clientId: event.clientId,
        event: event.kind,
        ok: !event.kind.endsWith("reject") && !event.kind.endsWith("deny"),
        detail: event.detail,
      }),
  });
  const tools = buildRegistry(config);
  let workflows: WorkflowEngine;
  try {
    workflows = new WorkflowEngine(db, config, engine, {
      tools,
      auth: { isPrincipalActive: auth.isPrincipalActive },
      dispatch: (name, args, ctx) => executeTool(tools, name, args, { ...ctx, workflows }),
      log,
    });
    engine.activateStartupAdmission();
  } catch (error) {
    engine.shutdown();
    if (!local) db.close();
    throw error;
  }
  const maintain = () => {
    const result = engine.prune();
    if (result.jobs > 0 || result.audit > 0) log("db.prune", `jobs=${result.jobs} audit=${result.audit}`);
    if (config.retention.vacuumAfterPrune && (result.jobs > 0 || result.audit > 0)) {
      const started = Date.now();
      engine.compact();
      log("db.compact", `ms=${Date.now() - started}`);
    }
  };
  if (config.retention.enabled) {
    try {
      maintain();
    } catch (error) { log("db.prune.error", String(error)); }
  }
  const maintenance = config.retention.enabled && config.retention.maintenanceIntervalHours > 0
    ? setInterval(() => {
        try {
          maintain();
        } catch (error) {
          log("db.prune.error", String(error));
        }
      }, config.retention.maintenanceIntervalHours * 3_600_000)
    : null;
  maintenance?.unref?.();
  const visualRuntime=startVisualRuntime(db,config,auth);
  const app = createApp({ config, db, engine, auth, tools, workflows });

  let bound: Bun.Server<undefined> | undefined, localListener: DisposableDeviceListener | undefined;
  try {
    const onError = (error: Error) => {
      log("http.error", earlyListener ? undefined : String(error));
      return new Response(JSON.stringify({ error: "internal error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    };
    if (earlyListener) {
      earlyListener.reload({ fetch: app.fetch, error: onError });
      bound = earlyListener;
    } else {
      bound = Bun.serve({
        hostname: config.host,
        port: config.port,
        fetch: app.fetch,
        idleTimeout: 120,
        error: onError,
      });
    }
    if (local) localListener = await local.start(VERSION);
  } catch (error) {
    if (local) bound?.stop(true);
    if (fixture || local) {
      // Both opt-in device paths use workspace mode without retention/watchdog.
      // Release namespace pins only when the gateway DB close is confirmed.
      try {
        shutdownSearches(db);
        engine.shutdown();
      } finally {
        handoffDb();
        closeDisposableGatewayDb(db);
      }
    }
    throw error;
  }
  const server = bound;

  if (earlyListener) log("serve.listen", `http://127.0.0.1:${server.port ?? config.port}`);
  else printBanner(config, server.port ?? config.port);
  log("serve.start", `tools=${tools.size}`);
  if (localListener) log("serve.local-device", localListener.origin);
  if (!earlyListener && (config.publicUrl.includes("127.0.0.1") || config.publicUrl.includes("localhost"))) {
    log("serve.warn", "publicUrl is localhost: ChatGPT cannot reach this until it is behind a tunnel");
  }

  let stopping = false;
  const checkStop = () => {
    if (existsSync(latch)) shutdown();
  };
  const watcher = setInterval(checkStop, 250);
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watcher);
    log("serve.stop");
    let fixtureCloseError: unknown;
    if (fixture) {
      try { await closeDeviceFixture(fixture); } catch (error) { fixtureCloseError = error; }
    } else if (localListener) {
      try { await localListener.close(); log("serve.local-device.closed"); }
      catch (error) { fixtureCloseError = error; }
    }
    try {
      server.stop(true);
      await visualRuntime?.shutdownWatchdog();
      shutdownSearches(db);
      engine.shutdown();
      if (process.platform === "linux" && !(await engine.waitUntilIdle(3000))) {
        throw new Error("Timed out waiting for tracked Linux jobs to finish shutdown");
      }
      if (fixture || localListener) closeDisposableGatewayDb(db);
      else db.close();
      if (fixtureCloseError !== undefined) throw fixtureCloseError;
      if (fixture) releaseDeviceFixtureBoot(fixture);
      else if (localListener) { localListener.releaseBoot(); log("serve.local-device.review-released"); }
      if (existsSync(latch)) writeFileSync(latch + ".ack", "gateway stopped\n", "utf8");
    } catch (error) {
      log("serve.stop.error", String(error));
      process.exit(1);
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  handoffDb();
  checkStop();
}

function cmdInit(argv: string[]): void {
  const { flags, positional } = parseFlags(argv);
  if (positional.length || [...flags.keys()].some(k => !["config", "profile", "force", "show-passphrase"].includes(k))) {
    fail("Usage: init --config <new-path> [--profile lab|workspace|owner] [--show-passphrase] [--force]");
  }
  const profile = flags.get("profile") ?? "lab";
  if (profile !== "lab" && profile !== "workspace" && profile !== "owner") fail("Expected profile: lab, workspace or owner");
  if (flags.has("show-passphrase") && (flags.get("show-passphrase") !== "true" || !process.stdout.isTTY)) {
    fail("--show-passphrase requires an interactive terminal; no configuration written");
  }
  if (flags.has("force") && flags.get("force") !== "true") fail("--force takes no value");
  if (!flags.get("config") || flags.get("config") === "true") fail("Pass --config with a new, explicit path");
  const path = resolvedConfigPath(flags);
  if (existsSync(path) && !flags.has("force")) fail("Configuration already exists; choose a new path");
  const passphrase = generatePassphrase();
  const hashed = Bun.password.hashSync(passphrase, { algorithm: "argon2id" });
  writeDefaultConfig(path, hashed, {
    accessProfile: profile === "owner" ? "owner" : "workspace",
    lab: profile === "lab",
    restrictScratch: profile !== "owner",
    exclusive: !flags.has("force"),
  });
  console.log(`Created ${path} (${profile}; loopback). No service has started.`);
  if (flags.has("show-passphrase")) console.log(`Save this private passphrase now: ${passphrase}`);
  if (profile === "lab") console.log("Use selftest for a disposable authenticated MCP smoke test.");
  if (profile === "owner") console.log("Owner tools run with your OS account permissions; named workspaces do not confine them.");
}

async function openAuth(config: BridgeConfig) {
  const db = openDb(config.dataDir);
  const auth = createAuthService({
    db,
    publicUrl: config.publicUrl,
    ownerLabel: config.ownerLabel,
    ownerPassphrase: config.ownerPassphrase,
    scopes: ALL_SCOPES,
  });
  return { db, auth };
}

async function cmdOwnerStop(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const path = resolvedConfigPath(flags);
  const config = loadConfig(path, flags.has("config-only") ? {} : process.env);
  // Latch first: a failure revoking credentials must not cause a restart or
  // prevent the running instance from beginning its graceful shutdown.
  const latch = ownerStopPath(path);
  if (!existsSync(latch)) rmSync(latch + ".ack", { force: true });
  writeFileSync(latch, "owner stop requested\n", "utf8");
  const { db, auth } = await openAuth(config);
  try {
    auth.revokeAll();
  } finally {
    db.close();
  }
  log("owner.stop", "Stop latch set; gateway credentials revoked.");
}

function cmdOwnerResume(argv: string[]): void {
  const { flags } = parseFlags(argv);
  const path = resolvedConfigPath(flags);
  loadConfig(path, flags.has("config-only") ? {} : process.env);
  rmSync(ownerStopPath(path) + ".ack", { force: true });
  rmSync(ownerStopPath(path), { force: true });
  log("owner.resume", "Stop latch cleared; revoked credentials stay revoked.");
}

async function cmdToken(argv: string[]): Promise<void> {
  const { flags, positional } = parseFlags(argv);
  const action = positional[0] ?? "list";
  const config = loadConfig(resolvedConfigPath(flags), flags.has("config-only") ? {} : process.env);
  const { auth } = await openAuth(config);

  if (action === "mint") {
    const scopes = (flags.get("scopes") ?? "bridge.read").split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = scopes.filter((s) => !ALL_SCOPES.includes(s));
    if (unknown.length) fail(`unknown scopes: ${unknown.join(", ")} (valid: ${ALL_SCOPES.join(", ")})`);
    const days = flags.has("days") ? Number(flags.get("days")) : undefined;
    const { token, id } = await auth.mintBypass({ label: flags.get("label") ?? "token", scopes, ttlDays: days });
    console.log(JSON.stringify({ id, token, scopes, expires_in_days: days ?? null }, null, 2));
    console.error("Store the token now; it is not recoverable later.");
    return;
  }
  if (action === "list") {
    console.log(JSON.stringify(auth.listBypassTokens(), null, 2));
    return;
  }
  if (action === "revoke") {
    const id = positional[1] ?? flags.get("id");
    if (!id) fail("usage: token revoke <id>");
    const ok = auth.revokeBypassToken(id);
    console.log(ok ? `revoked ${id}` : `no such token: ${id}`);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (action === "revoke-all") {
    auth.revokeAll();
    console.log("all tokens revoked");
    return;
  }
  fail(`unknown token action: ${action}`);
}

type PublicUrlIssue = { code: "public_url_local" | "public_url_invalid"; detail: string };
type ConnectionCode = PublicUrlIssue["code"] | "invalid_arguments" | "config_missing" | "config_invalid" |
  "owner_stopped" | "lab_config" | "non_loopback" | "local_healthy" | "wrong_service" | "unavailable" | "check_failed";

function publicUrlIssue(publicUrl: string): PublicUrlIssue | undefined {
  const url = new URL(publicUrl);
  const host = url.hostname.replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" ||
      host === "[::]" || host === "0.0.0.0" ||
      /^127\.\d+\.\d+\.\d+$/.test(host)) {
    return { code: "public_url_local", detail: "Public URL is local only. The hosted Site needs the configured HTTPS tunnel address." };
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return { code: "public_url_invalid", detail: "Use an HTTPS URL without credentials, query or fragment." };
  }
}

async function cmdDoctor(argv: string[]): Promise<void> {
  const { flags, positional } = parseFlags(argv);
  const json = flags.has("json");
  const report = (code: ConnectionCode, detail: string) => {
    if (!json) {
      if (code !== "local_healthy") fail(detail);
      console.log(detail);
      return;
    }
    // Stable, allowlisted output only. Never include paths, URLs, port, response bodies or exception text.
    const local_health = code === "local_healthy" ? "healthy" :
      code === "wrong_service" || code === "unavailable" ? code : "not_tested";
    console.log(JSON.stringify({ schema_version: 1, code, local_health, hosted_access: "not_tested" }));
    if (code !== "local_healthy") process.exitCode = 1;
  };
  // A typo in the read-only option must not fall through to database setup.
  if (positional.length || (json && !flags.has("connection")) ||
      [...flags].some(([k, v]) => k === "config" ? !v || v === "true" :
        !["config-only", "connection", "json"].includes(k) || v !== "true")) {
    return report("invalid_arguments", "Usage: doctor [--connection [--json]] [--config <path>] [--config-only]");
  }
  const cfgPath = resolvedConfigPath(flags);
  if (!existsSync(cfgPath)) return report("config_missing", "No configuration found. Check --config; use init only for a new installation.");
  let config: BridgeConfig;
  try {
    config = loadConfig(cfgPath, flags.has("config-only") ? {} : process.env);
  } catch {
    // JSON parser errors can include fragments of a passphrase or other private settings.
    return report("config_invalid", "Cannot read or validate the configuration. Check the file and environment overrides.");
  }

  if (flags.has("connection")) {
    // Never open/migrate the database or start processes while diagnosing a live installation.
    if (existsSync(ownerStopPath(cfgPath))) return report("owner_stopped", "Owner stop is set. Leave it in place until the owner confirms recovery.");
    if (config.lab) return report("lab_config", "This is a lab configuration. Select the regular gateway configuration.");
    if (!["127.0.0.1", "localhost"].includes(config.host)) return report("non_loopback", "Expected a loopback gateway. Check the selected configuration.");
    try {
      const issue = publicUrlIssue(config.publicUrl);
      if (issue) return report(issue.code, issue.detail);
      const { readOwnerHealth } = await import("../scripts/owner-tunnel-health.ts");
      const health = await readOwnerHealth(config.port);
      if (health === "wrong-service") return report("wrong_service", "An unexpected service or lab answered. Check the port before connecting the tunnel.");
      if (health === "unavailable") {
        return report("unavailable", "No healthy response on 127.0.0.1:" + config.port + ". Check the gateway task. A prior request's outcome may still be unknown.");
      }
      if (health === "healthy") {
        return report("local_healthy", "OK  Local gateway responded on 127.0.0.1:" + config.port + ". Tunnel, credentials and ChatGPT access were not tested.");
      }
    } catch {
      // A broken or missing check is not evidence of an outage.
    }
    return report("check_failed", "Could not run the local health check. Verify the installed package.");
  }

  const checks: Array<[string, boolean, string]> = [["bun", true, Bun.version], ["config", true, cfgPath]];
  const probe = (name: string, fn: () => boolean, hint = "") => {
    try {
      const ok = fn();
      checks.push([name, ok, ok ? "" : hint]);
    } catch (error) {
      checks.push([name, false, error instanceof Error ? error.message : String(error)]);
    }
  };

  probe("workspaces", () => Object.values(config.workspaces).every(
    (w) => existsSync(w.path) && statSync(w.path).isDirectory(),
  ), "Check for missing workspace directories.");
  probe("data dir", () => {
    mkdirSync(config.dataDir, { recursive: true });
    return true;
  });
  probe("database", () => {
    const db = openDb(config.dataDir);
    db.close();
    return true;
  });
  if (process.platform === "linux") {
    const shell = config.exec.shell;
    probe(`shell (${shell})`, () =>
      shell === "bash" || shell === "sh" ? !!linuxShellPath(shell) : shell !== "cmd" && !!Bun.which(shell),
      "Select an installed Linux shell (bash/sh), or explicitly configure pwsh if installed.",
    );
  }
  probe("cloudflared", () => {
    if (!Bun.which("cloudflared")) return false;
    const p = Bun.spawnSync({ cmd: ["cloudflared", "--version"], stdout: "ignore", stderr: "ignore" });
    return p.exitCode === 0;
  }, "Unavailable. Optional if using another tunnel.");
  probe("git", () => {
    const p = Bun.spawnSync({ cmd: ["git", "--version"], stdout: "ignore", stderr: "ignore" });
    return p.exitCode === 0;
  });
  probe("ripgrep", () => {
    const p = Bun.spawnSync({ cmd: ["rg", "--version"], stdout: "ignore", stderr: "ignore" });
    return p.exitCode === 0;
  });
  const issue = publicUrlIssue(config.publicUrl);
  checks.push(["public url", !issue, issue?.detail ?? "Format only; reachability not tested."]);

  const width = Math.max(...checks.map(([n]) => n.length));
  for (const [name, ok, detail] of checks) {
    console.log(`${ok ? "OK  " : "WARN"}  ${name.padEnd(width)}  ${detail}`);
  }
}

async function cmdSelftest(): Promise<void> {
  // JobEngine runs recovery at construction. Never open the operator's config
  // or database, even when --config or BRIDGE_DATA_DIR points to one.
  const tempRoot = mkdtempSync(join(tmpdir(), "local-bridge-selftest-"));
  try {
    const path = join(tempRoot, "bridge.config.json");
    writeDefaultConfig(path, generatePassphrase(), { accessProfile: "workspace" });
    const config = loadConfig(path, {}); // resolve paths under tempRoot without ambient overrides
    config.lab = true;
    console.log("Selftest: disposable loopback lab only; installed configuration and overrides ignored.");
    const db = openDb(config.dataDir);
    try {
      await runLabChecks(config, db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function runLabChecks(config: BridgeConfig, db: ReturnType<typeof openDb>): Promise<void> {
  const engine = new JobEngine(db, config, log);
  const auth = createAuthService({
    db,
    publicUrl: `http://127.0.0.1:${config.port}`,
    ownerLabel: config.ownerLabel,
    ownerPassphrase: config.ownerPassphrase,
    scopes: ALL_SCOPES,
  });
  const tools = buildRegistry(config);
  const app = createApp({ config, db, engine, auth, tools });
  const { token } = await auth.mintBypass({ label: "selftest", scopes: ["bridge.read", "bridge.write"] });
  const { request } = await import("node:http");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": "2025-06-18",
  };
  // Bun fetch can send loopback requests to an environment proxy. Use a
  // one-off local connection, without redirects, for the disposable credential.
  const probe = (path: "/health" | "/mcp", body?: string, authenticated = false) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port: server.port, path, agent: false,
        method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(5000),
        headers: authenticated ? headers : { "content-type": "application/json" },
      }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", chunk => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const call = async (body: unknown) => {
    const { status, text } = await probe("/mcp", JSON.stringify(body), true);
    if (status !== 200) throw new Error(`HTTP ${status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as { result?: unknown; error?: unknown };
  };
  const results: Array<[string, boolean, string]> = [];
  try {
    const response = await probe("/health");
    const health = JSON.parse(response.text) as { ok: boolean; lab: boolean };
    results.push(["health", response.status === 200 && health.ok === true && health.lab === true, JSON.stringify(health)]);

    const init = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "selftest", version: "1" } },
    });
    results.push(["mcp initialize", Boolean(init.result), JSON.stringify(init.result).slice(0, 200)]);

    const list = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const names = ((list.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    results.push(["tools/list", names.length === 4, names.join(",")]);

    const ping = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping", arguments: {} } });
    results.push(["tools/call ping", JSON.stringify(ping.result).includes("pong"), JSON.stringify(ping.result).slice(0, 200)]);

    const inc = await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "increment_counter", arguments: {} } });
    const counter = (inc.result as { structuredContent?: { counter?: number } } | undefined)?.structuredContent?.counter;
    results.push(["tools/call increment_counter", counter === 1, JSON.stringify(inc.result ?? null).slice(0, 200)]);

    const unauth = await probe("/mcp", "{}");
    results.push(["unauthenticated /mcp rejected", unauth.status === 401, `status=${unauth.status}`]);
  } finally {
    server.stop(true);
    engine.shutdown();
  }
  for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
  process.exitCode = results.every(([, ok]) => ok) ? 0 : 1;
}

function cmdVersion(): void {
  console.log(VERSION);
}

async function main(): Promise<void> {
  const [command = "help", ...rest] = process.argv.slice(2);
  switch (command) {
    case "serve":
      return cmdServe(rest);
    case "init":
      return cmdInit(rest);
    case "token":
      return cmdToken(rest);
    case "owner-stop":
      return cmdOwnerStop(rest);
    case "owner-resume":
      return cmdOwnerResume(rest);
    case "doctor":
      return cmdDoctor(rest);
    case "device-owner":
      return (await import("./devices/owner-management.ts")).runDeviceOwnerCommand(rest);
    case "device-client":
      if (rest[0] === "paired-read") {
        if (existsSync(new URL("../release-manifest.json", import.meta.url)) ||
            existsSync(new URL("../qualification-manifest.json", import.meta.url))) {
          throw Error("Paired readiness remains unavailable in packaged releases");
        }
        return (await import("./devices/paired-readiness.ts")).runPairedReadinessClient(rest);
      }
      return (await import("./devices/local-client.ts")).runDeviceClientCommand(rest);
    case "selftest":
      return cmdSelftest();
    case "version":
    case "--version":
      return cmdVersion();
    case "help":
    case "--help":
    default:
      console.log(`local-bridge ${VERSION}

Usage:
  bun run src/cli.ts init --config <new-path> [--profile lab|workspace|owner] [--show-passphrase] [--force]
  bun run src/cli.ts doctor [--config <path>] [--config-only]  (setup; may create or migrate the database)
  bun run src/cli.ts doctor --connection [--json] [--config <path>] [--config-only]  (read-only local check)
  bun run src/cli.ts serve [--lab] [--port N]
  bun run src/cli.ts serve --loopback-only --config-only --config <absolute-path>
  bun run src/cli.ts token mint --label site --scopes bridge.read,bridge.write [--days 365]
  bun run src/cli.ts token list
  bun run src/cli.ts token revoke <id>
  bun run src/cli.ts token revoke-all
  bun run src/cli.ts selftest  (disposable loopback lab; ignores --config and gateway overrides)
  bun run src/cli.ts owner-stop --config <path>
  bun run src/cli.ts owner-resume --config <path>
  bun run src/cli.ts device-owner status --review <path> --review-sha256 <independent-sha256>
  bun run src/cli.ts device-owner revoke --review <path> --review-sha256 <independent-sha256> --confirm-enrollment <id>
  bun run src/cli.ts device-client read --origin <literal-loopback-origin> --review <path> --review-sha256 <independent-sha256> --device-key <path>

Config: ${configPath()} (override with BRIDGE_CONFIG or --config)`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});

import { existsSync } from "node:fs";
import { resolve } from "node:path";

const RETRY_DELAYS = [1_000, 2_000, 4_000] as const;
const STABLE_MS = 60_000;

export async function superviseGateway(options: {
  stopped(): boolean;
  run(): Promise<void>;
  now(): number;
  wait(ms: number): Promise<void>;
  report(event: string): void;
}): Promise<number> {
  let failures = 0;
  while (!options.stopped()) {
    const started = options.now();
    try {
      await options.run();
    } catch {
      options.report("gateway spawn failed");
    }
    if (options.stopped()) return 0;

    if (options.now() - started >= STABLE_MS) failures = 0;
    const delay = RETRY_DELAYS[failures++];
    if (delay === undefined) {
      options.report("gateway restart limit reached");
      return 1;
    }

    options.report("gateway exited; retrying in " + delay + "ms");
    const deadline = options.now() + delay;
    while (!options.stopped()) {
      const remaining = deadline - options.now();
      if (remaining <= 0) break;
      await options.wait(Math.min(remaining, 125));
    }
  }
  return 0;
}

if (import.meta.main) {
  const [rawConfig, ...flags] = process.argv.slice(2);
  if (!rawConfig || !(flags.length === 0 || (flags.length === 1 && flags[0] === "--lab"))) {
    throw Error("Supply the exact gateway config and optionally --lab.");
  }
  const config = resolve(rawConfig);
  const cli = resolve(import.meta.dir, "cli.ts");
  const latch = config + ".owner-stopped";
  let cancelled = false;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const cancel = () => {
    cancelled = true;
    // Operator emergency stop instead uses the durable latch; the gateway
    // then drains tracked children and writes its own acknowledgement.
    if (child?.exitCode === null) child.kill();
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  process.exitCode = await superviseGateway({
    stopped: () => cancelled || existsSync(latch),
    async run() {
      child = Bun.spawn([process.execPath, cli, "serve", "--config", config, "--config-only", ...flags], {
        windowsHide: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      try {
        await child.exited;
      } finally {
        child = undefined;
      }
    },
    now: () => performance.now(),
    wait: (ms) => Bun.sleep(ms),
    report: (event) => console.error("gateway.watchdog: " + event),
  });
}
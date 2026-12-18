import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JobEngine } from "../src/jobs/engine.ts";
import { buildRegistry, executeTool } from "../src/tools/index.ts";
import { makeOwnerConfig, makeTempDir, memoryDb, readPrincipal } from "./helpers.ts";

test("image reader checks the leaf name before inspecting file format", async () => {
  const root = makeTempDir("synapse-visual-names-");
  const config = makeOwnerConfig(root);
  const db = memoryDb();
  const engine = new JobEngine(db, config);
  try {
    const registry = buildRegistry(config);
    const ctx = { config, db, engine, principal: readPrincipal };
    // All fixtures are deliberately ordinary non-image text with no secrets.
    for (const [filename, code] of [
      [".env.fixture", "protected_file"],
      ["credentials.sample", "protected_file"],
      ["ordinary.txt", "unsupported_image_format"],
    ] as const) {
      const path = join(root, filename);
      writeFileSync(path, "harmless fixture text");
      const out = await executeTool(registry, "visual_image_read", { path }, ctx);
      expect(out.isError).toBe(true);
      expect(out.structured).toMatchObject({ error: { code } });
      expect(out.content).toBeUndefined();
    }
  } finally {
    engine.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

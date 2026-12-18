import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { assertWritable, ok, resolveToolTarget, ToolError, type ToolDef } from "./types.ts";

const MiB = 1024 * 1024;
const helper = fileURLToPath(new URL("../pdf-edit-worker.ts", import.meta.url));
const path = z.string().min(1).max(4096);
const version = z.string().regex(/^[0-9a-f]{64}$/);
const pageIndexes = z.array(z.number().int().min(0).max(199)).min(1).max(200);
const operation = z.discriminatedUnion("type", [
  z.object({ type: z.literal("remove"), pages: pageIndexes.refine(
    (pages) => new Set(pages).size === pages.length, "Remove indexes must be unique.") }),
  z.object({ type: z.literal("insert"), at: z.number().int().min(0).max(200), source_path: path,
    pages: pageIndexes, version_token: version.optional() }),
]);
let editing = false;
const changed = () => new ToolError("PDF changed; check the source before editing again.", "file_changed");
const tooLarge = () => new ToolError("PDF edit exceeds input, output, or page limits.", "pdf_edit_limit");
const exists = () => new ToolError("Output already exists; choose a new PDF filename.", "exists");

async function readInput(absolute: string, remaining: number): Promise<Buffer> {
  const handle = await open(absolute, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new ToolError("Select a regular PDF.", "invalid_pdf");
    if (before.size > Math.min(8 * MiB, remaining)) throw tooLarge();
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const piece = await handle.read(bytes, length, bytes.length - length, length);
      if (!piece.bytesRead) break;
      length += piece.bytesRead;
    }
    const after = await handle.stat();
    if (length !== before.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw changed();
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new ToolError("Select a valid PDF.", "invalid_pdf");
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

async function transform(inputs: Buffer[], actions: unknown[]) {
  const child = Bun.spawn([process.execPath, helper, JSON.stringify({ lengths: inputs.map(x => x.length), actions })], {
    stdin: new Blob(inputs.map(x => new Uint8Array(x))), stdout: "pipe", stderr: "ignore", env: {}, windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, 10_000);
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 8 * MiB + 2) throw tooLarge();
      chunks.push(part.value);
    }
    const code = await child.exited;
    if (timedOut) throw new ToolError("PDF edit took too long.", "pdf_timeout");
    if (code !== 0) throw new ToolError("PDF editor did not complete.", "pdf_parser_error");
    const out = Buffer.concat(chunks, size);
    if (size === 1) {
      if (out[0] === 1) throw new ToolError("PDF structure could not be edited.", "invalid_pdf");
      if (out[0] === 2) throw new ToolError("A page index is outside its document.", "pdf_page_out_of_range");
      if (out[0] === 3) throw new ToolError("Interactive PDFs are not supported by page editing.", "unsupported_pdf");
      if (out[0] === 4) throw tooLarge();
      if (out[0] === 5) throw new ToolError("Output must contain at least one page.", "pdf_no_pages");
      if (out[0] === 6) throw new ToolError("Encrypted PDFs are not supported by page editing.", "pdf_password_required");
    }
    if (size < 7 || out[0] !== 0 || out[1]! < 1 || out[1]! > 200 ||
        out.subarray(2, 7).toString("ascii") !== "%PDF-") {
      throw new ToolError("PDF editor returned an invalid response.", "pdf_parser_error");
    }
    return { bytes: out.subarray(2), pageCount: out[1]! };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await reader.cancel().catch(() => {});
    await child.exited.catch(() => {});
  }
}

export const pdfEditTools: ToolDef[] = [{
  name: "pdf_edit_pages",
  title: "Insert or remove pages in a new PDF copy",
  description: "Create a new PDF from one local PDF and optional inserted pages from other local PDFs. Never overwrite a file. Operations apply in order using zero-based indexes. Not for encrypted or interactive PDFs.",
  scope: "write", readOnly: false, destructive: true,
  schema: {
    source_path: path, output_path: path, cwd: z.string().optional(), workspace: z.string().optional(),
    source_version_token: version.optional(), operations: z.array(operation).min(1).max(12),
  },
  async handler(args, ctx) {
    if (editing) throw new ToolError("Another PDF edit is running.", "pdf_busy");
    editing = true;
    try {
      const output = resolveToolTarget(ctx, args, { pathKey: "output_path" });
      assertWritable(ctx, output);
      if (!output.absolute.toLowerCase().endsWith(".pdf")) throw new ToolError("Output needs a .pdf filename.", "invalid_arguments");
      try { await lstat(output.absolute); throw exists(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const inputs: Buffer[] = [];
      const loaded = new Map<string, { index: number; sha256: string }>();
      let remaining = 16 * MiB;
      async function addInput(source_path: string, token?: string) {
        const source = resolveToolTarget(ctx, { ...args, source_path }, { pathKey: "source_path", mustExist: true });
        let hit = loaded.get(source.absolute);
        if (!hit) {
          if (inputs.length >= 4) throw tooLarge();
          const bytes = await readInput(source.absolute, remaining);
          remaining -= bytes.length;
          hit = { index: inputs.length, sha256: createHash("sha256").update(bytes).digest("hex") };
          loaded.set(source.absolute, hit);
          inputs.push(bytes);
        }
        if (token && token !== hit.sha256) throw changed();
        return hit.index;
      }
      await addInput(args.source_path as string, args.source_version_token as string | undefined);
      const actions = [];
      for (const op of args.operations as Array<z.infer<typeof operation>>) {
        actions.push(op.type === "remove" ? op : {
          type: op.type, at: op.at, pages: op.pages,
          input: await addInput(op.source_path, op.version_token),
        });
      }
      const { bytes, pageCount } = await transform(inputs, actions);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const staged = join(dirname(output.absolute), ".bridge-pdf-" + randomUUID() + ".tmp");
      const handle = await open(staged, "wx", 0o600);
      try {
        try { await handle.writeFile(bytes); await handle.sync(); }
        finally { await handle.close(); }
        try { await link(staged, output.absolute); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exists(); throw error; }
      } finally {
        await rm(staged, { force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
      }
      return ok({ path: output.absolute, bytes: bytes.length, sha256, page_count: pageCount, mode: "create" });
    } finally { editing = false; }
  },
}];

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ok, resolveToolTarget, ToolError, type ToolDef } from "./types.ts";

const maxInput = 8 * 1024 * 1024;
const maxOutput = 160 * 1024;
const helper = fileURLToPath(new URL("../pdf-text-worker.ts", import.meta.url));
let inflight = 0;

const resultSchema = z.union([
  z.object({ error: z.enum(["pdf_password_required", "invalid_pdf"]) }),
  z.object({ page_count: z.number().int().positive(), pages: z.array(z.object({
    page: z.number().int().positive(), text: z.string(), truncated: z.boolean(),
  })).max(5) }),
]);

export const pdfTools: ToolDef[] = [{
  name: "pdf_read",
  title: "Read text from selected PDF pages",
  description: "Extract the existing text layer from a local PDF up to 8 MiB. Offset is a zero-based page index; limit is 1 to 5 pages. No OCR, rendering, or editing. Reuse version_token when paging.",
  scope: "read", readOnly: true,
  schema: {
    path: z.string().min(1).max(4096), cwd: z.string().optional(), workspace: z.string().optional(),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.number().int().min(1).max(5).default(1),
    version_token: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  },
  async handler(args, ctx) {
    if (inflight >= 2) throw new ToolError("PDF readers are busy; retry soon.", "pdf_busy");
    inflight++;
    try {
      const target = resolveToolTarget(ctx, args, { mustExist: true });
      const handle = await open(target.absolute, "r");
      let data: Buffer;
      try {
        const before = await handle.stat();
        if (!before.isFile()) throw new ToolError("Select a regular PDF file.", "invalid_pdf");
        if (before.size > maxInput) throw new ToolError("PDF exceeds 8 MiB.", "pdf_too_large");
        const buffer = Buffer.alloc(before.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const part = await handle.read(buffer, length, buffer.length - length, length);
          if (!part.bytesRead) break;
          length += part.bytesRead;
        }
        const after = await handle.stat();
        if (length !== before.size || after.size !== before.size || before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs) throw new ToolError("PDF changed while being read.", "file_changed");
        data = buffer.subarray(0, length);
      } finally { await handle.close(); }
      if (data.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw new ToolError("Selected file is not a PDF.", "invalid_pdf");
      }
      const version = createHash("sha256").update(data).digest("hex");
      if (args.version_token && version !== args.version_token) {
        throw new ToolError("PDF changed; start again from page zero.", "file_changed");
      }
      const offset = args.offset as number;
      const child = Bun.spawn([process.execPath, helper, String(offset), String(args.limit)], {
        stdin: new Blob([new Uint8Array(data)]), stdout: "pipe", stderr: "ignore", windowsHide: true,
        env: {},
      });
      let expired = false;
      const timeout = setTimeout(() => { expired = true; child.kill(); }, 8000);
      const reader = child.stdout.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          length += part.value.length;
          if (length > maxOutput) throw new ToolError("PDF response exceeded its limit.", "pdf_output_limit");
          chunks.push(part.value);
        }
        const code = await child.exited;
        if (expired) throw new ToolError("PDF extraction took too long.", "pdf_timeout");
        if (code !== 0) throw new ToolError("PDF parser did not complete.", "pdf_parser_error");
        let message: unknown;
        try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw new ToolError("PDF parser returned an invalid response.", "pdf_parser_error"); }
        const parsed = resultSchema.safeParse(message);
        if (!parsed.success) throw new ToolError("PDF parser returned an invalid response.", "pdf_parser_error");
        const value = parsed.data;
        if ("error" in value) throw new ToolError(value.error === "pdf_password_required"
          ? "This PDF requires a password." : "PDF structure could not be read.", value.error);
        if (offset >= value.page_count) throw new ToolError("Page offset is outside the PDF.", "pdf_page_out_of_range");
        const next = offset + value.pages.length;
        return ok({ ...value, version_token: version, next_offset: next < value.page_count ? next : null });
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null) child.kill();
        await reader.cancel().catch(() => {});
        await child.exited.catch(() => {});
      }
    } finally { inflight--; }
  },
}];

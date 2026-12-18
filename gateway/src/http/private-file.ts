import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { resolveToolTarget, type ToolContext } from "../tools/types.ts";

export const privateFileLimit = 8 * 1024 * 1024;
const maxRequest = 4096;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const expected = z.object({ size: z.number().int().min(0).max(privateFileLimit), sha256: digest, version: digest }).strict();
const path = z.string().min(1).max(768).refine((value) =>
  isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value) && !/^[/\\]{2}/.test(value));
const input = z.discriminatedUnion("op", [
  z.object({ contract_version: z.literal(1), op: z.literal("describe"), path }).strict(),
  z.object({ contract_version: z.literal(1), op: z.literal("read"), path, expected }).strict(),
]);
type Receipt = z.infer<typeof expected>;

class DownloadError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

function errorReply(code: string, status: number) {
  return Response.json({ ok: false, contract_version: 1, error: code }, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function parseRequest(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    throw new DownloadError("invalid_content_type", 415);
  if (request.headers.has("range")) throw new DownloadError("range_unsupported", 416);
  const reader = request.body?.getReader();
  if (!reader) throw new DownloadError("invalid_arguments", 400);
  const bytes = new Uint8Array(maxRequest);
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > maxRequest - offset) {
        // Cancellation must not hold the handler open while the sender is still uploading.
        void reader.cancel().catch(() => {});
        throw new DownloadError("body_too_large", 413);
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally { reader.releaseLock(); }
  const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
  const parsed = input.safeParse(json);
  if (!parsed.success) throw new DownloadError("invalid_arguments", 400);
  return parsed.data;
}

function version(s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return createHash("sha256").update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")).digest("hex");
}

async function snapshot(file: string, requested: Receipt | undefined, signal: AbortSignal, secrets: string[]) {
  const named = await stat(file, { bigint: true });
  if (!named.isFile()) throw new DownloadError("not_file", 400);
  if (named.size > BigInt(privateFileLimit)) throw new DownloadError("attachment_too_large", 413);
  const handle = await open(file, "r");
  try {
    const start = await handle.stat({ bigint: true });
    if (!start.isFile()) throw new DownloadError("not_file", 400);
    if (start.size > BigInt(privateFileLimit)) throw new DownloadError("attachment_too_large", 413);
    const token = version(start);
    const size = Number(start.size);
    if (token !== version(named) || (requested && (requested.size !== size || requested.version !== token)))
      throw new DownloadError("file_changed", 409);
    const buffer = new Uint8Array(size);
    for (let offset = 0; offset < size;) {
      if (signal.aborted) throw new DownloadError("read_aborted", 499);
      const { bytesRead } = await handle.read(buffer, offset, Math.min(512 * 1024, size - offset), offset);
      if (bytesRead <= 0) throw new DownloadError("file_changed", 409);
      offset += bytesRead;
    }
    if (signal.aborted) throw new DownloadError("read_aborted", 499);
    if (token !== version(await handle.stat({ bigint: true })) || token !== version(await stat(file, { bigint: true })))
      throw new DownloadError("file_changed", 409);
    const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (secrets.some((secret) => secret.length > 0 && view.includes(secret)))
      throw new DownloadError("protected_file", 403);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    if (requested && requested.sha256 !== sha256) throw new DownloadError("file_changed", 409);
    return { buffer, receipt: { version: token, sha256, size } };
  } finally { await handle.close(); }
}

export function privateFileEndpoint() {
  let readers = 0;
  return async function serve(request: Request, ctx: ToolContext, presentedToken: string) {
    if (readers >= 2) return { response: errorReply("download_busy", 429), code: "download_busy" };
    readers++;
    try {
      let args;
      try { args = await parseRequest(request); }
      catch (error) {
        if (error instanceof DownloadError) throw error;
        throw new DownloadError("invalid_arguments", 400);
      }
      let target;
      try {
        target = resolveToolTarget(ctx, { path: args.path }, { mustExist: true });
      } catch {
        throw new DownloadError("file_unavailable", 404);
      }
      const { buffer, receipt } = await snapshot(
        target.absolute, args.op === "read" ? args.expected : undefined, request.signal,
        [presentedToken, ctx.config.ownerPassphrase],
      );
      const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
      const response = args.op === "describe"
        ? Response.json({ ok: true, contract_version: 1, ...receipt, filename: basename(target.absolute) }, { headers })
        : new Response(buffer, { headers: { ...headers, "Content-Type": "application/octet-stream",
            "Content-Length": String(receipt.size), "X-Bridge-File-Version": receipt.version,
            "X-Bridge-SHA256": receipt.sha256 } });
      return { response, code: args.op };
    } catch (error) {
      const failure = error instanceof DownloadError ? error : new DownloadError("file_unavailable", 404);
      return { response: errorReply(failure.code, failure.status), code: failure.code };
    } finally { readers--; }
  };
}

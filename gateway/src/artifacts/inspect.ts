import { createHash } from "node:crypto";
import { open, lstat, type FileHandle } from "node:fs/promises";
import { basename, extname } from "node:path";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { isSecretFile } from "../projects/detect.ts";
import { fileVersionToken } from "../tools/binary.ts";
import { withTimeout } from "../tools/inspect.ts";
import {
  errorPayload,
  ok,
  resolveToolTarget,
  ToolError,
  type ToolContext,
  type ToolDef,
} from "../tools/types.ts";

const HASH_CHUNK = 256 * 1024;
const HEADER_BYTES = 4096;
const JPEG_HEADER_BYTES = 64 * 1024;
const TEXT_SAMPLE_BYTES = 8192;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_CENTRAL_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_TEXT_BYTES = 48 * 1024;
const CONCURRENCY = 3;

export interface ArtifactInspectOptions {
  workspace?: string;
  cwd?: string;
  computeSha256: boolean;
  previewBytes: number;
  maxArchiveEntries: number;
  maxHashBytes: number;
}

interface FormatEvidence {
  media_type: string;
  format: string;
  confidence: number;
  evidence: string[];
  warnings: string[];
  details?: Record<string, unknown>;
}

interface ArchiveSummary {
  entries: Array<{ name: string; compressed_bytes: number; uncompressed_bytes: number; method: number; unsafe: boolean }>;
  entry_count: number;
  total_compressed: number;
  total_uncompressed: number;
  truncated: boolean;
  warnings: string[];
}

export interface ArtifactInspection {
  path: string;
  absolute_path: string;
  filename: string;
  size: number;
  birthtime: string | null;
  mtime: string;
  ctime: string;
  version_token: string;
  format: {
    media_type: string;
    format: string;
    confidence: number;
    evidence: string[];
    extension_mismatch: boolean;
  };
  metadata: Record<string, unknown>;
  verification: {
    metadata_checked: true;
    content_sampled: boolean;
    sha256: string | null;
    sha256_verified: boolean;
    expected_sha256: string | null;
    expected_sha256_match: boolean | null;
  };
  preview: { text: string; bytes: number; truncated: boolean; encoding: string; untrusted: true } | null;
  warnings: string[];
}

function asBigInt(value: bigint | number): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function iso(value: Date | bigint): string {
  const date = value instanceof Date ? value : new Date(Number(value / 1_000_000n));
  return date.toISOString();
}

function versionOf(info: Awaited<ReturnType<FileHandle["stat"]>>): string {
  return fileVersionToken({
    dev: asBigInt(info.dev),
    ino: asBigInt(info.ino),
    size: asBigInt(info.size),
    mtimeNs: asBigInt((info as any).mtimeNs),
    ctimeNs: asBigInt((info as any).ctimeNs),
  });
}

async function readRange(handle: FileHandle, offset: number, length: number, signal: AbortSignal): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    if (signal.aborted) throw new ToolError("Artifact inspection deadline expired", "timeout");
    const { bytesRead } = await handle.read(out, done, length - done, offset + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return out.subarray(0, done);
}

async function hashFile(handle: FileHandle, size: number, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK);
  let offset = 0;
  while (offset < size) {
    if (signal.aborted) throw new ToolError("Artifact inspection deadline expired", "timeout");
    const { bytesRead } = await handle.read(buffer, 0, Math.min(HASH_CHUNK, size - offset), offset);
    if (bytesRead === 0) throw new ToolError("File ended while hashing; it changed during inspection", "file_changed");
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex");
}

function extensionOf(name: string): string {
  return extname(name).toLowerCase();
}

function hasExtensionMismatch(format: string, filename: string): boolean {
  const ext = extensionOf(filename);
  const accepted: Record<string, string[]> = {
    ".pdf": ["pdf"], ".zip": ["zip"], ".docx": ["docx"], ".xlsx": ["xlsx"], ".pptx": ["pptx"],
    ".png": ["png"], ".jpg": ["jpeg"], ".jpeg": ["jpeg"], ".webp": ["webp"], ".gif": ["gif"],
    ".mp4": ["mp4"], ".webm": ["webm"], ".ogg": ["ogg"], ".wav": ["wav"], ".mp3": ["mp3"], ".flac": ["flac"],
    ".json": ["json", "text"], ".csv": ["csv", "text"], ".md": ["markdown", "text"], ".txt": ["text"], ".log": ["text"],
    ".exe": ["pe"], ".dll": ["pe"], ".so": ["elf"], ".dylib": ["mach-o", "unknown"],
  };
  const expected = accepted[ext];
  return !!expected && !expected.includes(format);
}

function startsWith(buffer: Buffer, signature: number[] | string): boolean {
  const bytes = typeof signature === "string" ? Buffer.from(signature, "latin1") : Buffer.from(signature);
  return buffer.length >= bytes.length && buffer.subarray(0, bytes.length).equals(bytes);
}

function ascii(buffer: Buffer, offset: number, length: number): string {
  return buffer.subarray(offset, offset + length).toString("latin1");
}

function utf16Bom(sample: Buffer): "utf-16le" | "utf-16be" | null {
  return startsWith(sample, [0xff, 0xfe]) ? "utf-16le"
    : startsWith(sample, [0xfe, 0xff]) ? "utf-16be" : null;
}

function detectFormat(header: Buffer, filename: string): FormatEvidence {
  const ext = extensionOf(filename);
  const evidence: string[] = [];
  const warnings: string[] = [];
  const media = (media_type: string, format: string, confidence: number, details?: Record<string, unknown>): FormatEvidence => ({
    media_type, format, confidence, evidence, warnings, ...(details ? { details } : {}),
  });

  if (header.length === 0) return media("application/x-empty", "empty", 0.99, { empty: true });

  if (startsWith(header, "%PDF-")) {
    evidence.push("magic:%PDF-");
    if (ext && ext !== ".pdf") warnings.push(`extension ${ext} disagrees with PDF signature`);
    return media("application/pdf", "pdf", 0.99);
  }
  if (startsWith(header, [0x50, 0x4b, 0x03, 0x04]) || startsWith(header, [0x50, 0x4b, 0x05, 0x06])) {
    evidence.push("magic:ZIP");
    return media("application/zip", "zip", 0.98);
  }
  if (startsWith(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    evidence.push("magic:PNG");
    return media("image/png", "png", 0.99);
  }
  if (startsWith(header, [0xff, 0xd8, 0xff])) {
    evidence.push("magic:JPEG");
    return media("image/jpeg", "jpeg", 0.99);
  }
  if (startsWith(header, "GIF87a") || startsWith(header, "GIF89a")) {
    evidence.push("magic:GIF");
    return media("image/gif", "gif", 0.99);
  }
  if (header.length >= 12 && ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 4) === "WEBP") {
    evidence.push("magic:RIFF/WEBP");
    return media("image/webp", "webp", 0.99);
  }
  if (header.length >= 12 && ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 4) === "WAVE") {
    evidence.push("magic:RIFF/WAVE");
    return media("audio/wav", "wav", 0.99);
  }
  if (startsWith(header, "fLaC")) {
    evidence.push("magic:fLaC");
    return media("audio/flac", "flac", 0.98);
  }
  if (startsWith(header, "OggS")) {
    evidence.push("magic:OggS");
    return media("application/ogg", "ogg", 0.9);
  }
  if (header.length >= 12 && ascii(header, 4, 4) === "ftyp") {
    evidence.push("magic:ISO-BMFF ftyp");
    const brand = ascii(header, 8, 4);
    return media("video/mp4", "mp4", 0.9, { brand });
  }
  if (startsWith(header, [0x1a, 0x45, 0xdf, 0xa3])) {
    evidence.push("magic:EBML");
    return media("video/webm", "webm", 0.85);
  }
  // FF FE also matches the raw MPEG sync prefix. A BOM in a text file
  // should take the text path; keep audio classification for MPEG files.
  const bom = utf16Bom(header);
  if (bom && [".txt", ".log", ".md", ".json", ".csv", ".tsv"].includes(ext)) {
    evidence.push("encoding-bom:" + bom, "extension:" + ext);
    if (ext === ".json") return media("application/json", "json", 0.65);
    if (ext === ".csv") return media("text/csv", "csv", 0.65);
    if (ext === ".md") return media("text/markdown", "markdown", 0.65);
    return media("text/plain", "text", 0.65);
  }
  if (startsWith(header, "ID3") || (header.length >= 2 && header[0] === 0xff && (header[1]! & 0xe0) === 0xe0)) {
    evidence.push("magic:MPEG audio");
    return media("audio/mpeg", "mp3", 0.8);
  }
  if (startsWith(header, "MZ")) {
    evidence.push("magic:MZ");
    return media("application/vnd.microsoft.portable-executable", "pe", 0.98);
  }
  if (startsWith(header, [0x7f, 0x45, 0x4c, 0x46])) {
    evidence.push("magic:ELF");
    return media("application/x-elf", "elf", 0.98);
  }

  const expectedByExtension: Record<string, [string, string]> = {
    ".pdf": ["application/pdf", "pdf"], ".zip": ["application/zip", "zip"],
    ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
    ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
    ".pptx": ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
    ".png": ["image/png", "png"], ".jpg": ["image/jpeg", "jpeg"], ".jpeg": ["image/jpeg", "jpeg"],
    ".webp": ["image/webp", "webp"], ".gif": ["image/gif", "gif"],
    ".mp4": ["video/mp4", "mp4"], ".webm": ["video/webm", "webm"], ".ogg": ["application/ogg", "ogg"],
    ".wav": ["audio/wav", "wav"], ".mp3": ["audio/mpeg", "mp3"], ".flac": ["audio/flac", "flac"],
    ".json": ["application/json", "json"], ".csv": ["text/csv", "csv"], ".md": ["text/markdown", "markdown"],
    ".txt": ["text/plain", "text"], ".log": ["text/plain", "text"], ".exe": ["application/vnd.microsoft.portable-executable", "pe"],
    ".dll": ["application/vnd.microsoft.portable-executable", "pe"], ".so": ["application/x-elf", "elf"],
    ".dylib": ["application/x-mach-binary", "mach-o"],
  };
  const expected = expectedByExtension[ext];
  if (expected) {
    evidence.push(`extension:${ext}`);
    if (ext === ".json" || ext === ".csv" || ext === ".md" || ext === ".txt" || ext === ".log") {
      const text = header.toString("utf8").replace(/^\uFEFF/, "");
      if (ext === ".json" && !/^[\s]*[\[{]/.test(text)) warnings.push("JSON extension but content does not start with an object or array");
      return media(expected[0], expected[1], 0.6);
    }
    warnings.push(`extension ${ext} has no matching recognized signature in the first ${header.length} bytes`);
    return media(expected[0], expected[1], 0.35, { signature_match: false });
  }

  const text = header.toString("utf8");
  if (!header.includes(0) && !text.includes("\uFFFD")) {
    evidence.push("printable-header");
    return media("text/plain", "text", 0.45);
  }
  evidence.push("unrecognized-signature");
  warnings.push("format is not recognized");
  return media("application/octet-stream", "unknown", 0.15);
}

function mediaFromZipNames(names: string[]): { media_type: string; format: string } | null {
  if (names.some((name) => name === "word/document.xml")) {
    return { media_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", format: "docx" };
  }
  if (names.some((name) => name === "xl/workbook.xml")) {
    return { media_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", format: "xlsx" };
  }
  if (names.some((name) => name === "ppt/presentation.xml")) {
    return { media_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", format: "pptx" };
  }
  return null;
}

function parseZipCentralDirectory(directory: Buffer, entryCount: number, maxEntries: number): ArchiveSummary {
  const entries: ArchiveSummary["entries"] = [];
  const warnings: string[] = [];
  let at = 0;
  const wanted = Math.min(maxEntries, MAX_ZIP_ENTRIES, entryCount);
  while (entries.length < wanted) {
    if (at + 46 > directory.length) throw new ToolError("Malformed ZIP central directory: truncated entry", "invalid_container");
    if (directory.readUInt32LE(at) !== 0x02014b50) throw new ToolError("Malformed ZIP central-directory entry", "invalid_container");
    const flags = directory.readUInt16LE(at + 8);
    const method = directory.readUInt16LE(at + 10);
    const compressed = directory.readUInt32LE(at + 20);
    const uncompressed = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > directory.length) throw new ToolError("Malformed ZIP central directory: entry exceeds directory", "invalid_container");
    const name = directory.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const unsafe = name.includes("\0") || name.startsWith("/") || name.startsWith("\\")
      || /^[a-zA-Z]:/.test(name) || name.split(/[\\/]/).some((part) => part === "..");
    if (unsafe) warnings.push(`unsafe archive entry: ${name.slice(0, 120)}`);
    if ((flags & 0x1) !== 0) warnings.push(`encrypted archive entry: ${name.slice(0, 80)}`);
    entries.push({ name: name.slice(0, 200), compressed_bytes: compressed, uncompressed_bytes: uncompressed, method, unsafe });
    at = next;
  }
  const totalCompressed = entries.reduce((sum, entry) => sum + entry.compressed_bytes, 0);
  const totalUncompressed = entries.reduce((sum, entry) => sum + entry.uncompressed_bytes, 0);
  if (entries.some((entry) => entry.compressed_bytes > 0 && entry.uncompressed_bytes / entry.compressed_bytes > 100)) {
    warnings.push("possible decompression bomb: an entry expands more than 100:1");
  }
  if (totalUncompressed > 10 * 1024 * 1024 * 1024) warnings.push("archive declares more than 10 GiB of uncompressed data");
  if (entryCount > entries.length) warnings.push(`archive entry list truncated at ${entries.length} of ${entryCount}`);
  return {
    entries, entry_count: entryCount, total_compressed: totalCompressed,
    total_uncompressed: totalUncompressed, truncated: entryCount > entries.length, warnings,
  };
}

async function zipDetails(handle: FileHandle, size: number, maxEntries: number, signal: AbortSignal) {
  if (size > Number.MAX_SAFE_INTEGER) throw new ToolError("Archive is too large to inspect", "artifact_too_large");
  const tailLength = Math.min(size, MAX_ZIP_CENTRAL_BYTES + 65_557);
  const tailStart = Math.max(0, size - tailLength);
  const tail = await readRange(handle, tailStart, tailLength, signal);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new ToolError("ZIP end-of-central-directory record was not found within the bounded inspection window", "invalid_container");
  if (eocd + 22 > tail.length) throw new ToolError("ZIP end-of-central-directory record is truncated", "invalid_container");
  const entryCount = tail.readUInt16LE(eocd + 10);
  const directorySize = tail.readUInt32LE(eocd + 12);
  const directoryOffset = tail.readUInt32LE(eocd + 16);
  if (directorySize > MAX_ZIP_CENTRAL_BYTES) throw new ToolError("ZIP central directory exceeds the inspection limit", "artifact_too_large");
  if (directoryOffset + directorySize > size) throw new ToolError("ZIP central directory is outside the file", "invalid_container");
  if (directoryOffset >= tailStart) {
    const relative = directoryOffset - tailStart;
    if (relative + directorySize > tail.length) throw new ToolError("ZIP central directory exceeds the bounded tail", "invalid_container");
    return parseZipCentralDirectory(tail.subarray(relative, relative + directorySize), entryCount, maxEntries);
  }
  const directory = await readRange(handle, directoryOffset, directorySize, signal);
  return parseZipCentralDirectory(directory, entryCount, maxEntries);
}

function parsePng(header: Buffer): Record<string, unknown> | null {
  if (header.length < 29 || ascii(header, 12, 4) !== "IHDR") return null;
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20), bit_depth: header[24], color_type: header[25] };
}

function parseGif(header: Buffer): Record<string, unknown> | null {
  if (header.length < 10) return null;
  return { width: header.readUInt16LE(6), height: header.readUInt16LE(8) };
}

function parseWebp(header: Buffer): Record<string, unknown> | null {
  if (header.length < 30) return null;
  const chunk = ascii(header, 12, 4);
  if (chunk === "VP8X") {
    return { width: 1 + header.readUIntLE(24, 3), height: 1 + header.readUIntLE(27, 3), layout: "VP8X" };
  }
  if (chunk === "VP8 ") {
    const at = header.indexOf(Buffer.from([0x9d, 0x01, 0x2a]));
    if (at >= 0 && at + 7 <= header.length) return { width: header.readUInt16LE(at + 3) & 0x3fff, height: header.readUInt16LE(at + 5) & 0x3fff, layout: "VP8" };
  }
  return { layout: chunk || null };
}

function parseJpeg(header: Buffer): Record<string, unknown> | null {
  let at = 2;
  while (at + 9 < header.length) {
    if (header[at] !== 0xff) { at++; continue; }
    const marker = header[at + 1]!;
    if (marker === 0xd8 || marker === 0xd9) { at += 2; continue; }
    const length = header.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > header.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: header.readUInt16BE(at + 7), height: header.readUInt16BE(at + 5), components: header[at + 9] ?? null };
    }
    at += 2 + length;
  }
  return null;
}

function parseWav(header: Buffer, size: number): Record<string, unknown> | null {
  if (header.length < 44 || ascii(header, 12, 4) !== "fmt ") return null;
  const channels = header.readUInt16LE(22);
  const sampleRate = header.readUInt32LE(24);
  const bits = header.readUInt16LE(34);
  const dataSize = size - 44;
  return { channels, sample_rate: sampleRate, bits_per_sample: bits, duration_s: sampleRate > 0 ? dataSize / (sampleRate * channels * Math.max(1, bits / 8)) : null };
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function parsePe(header: Buffer): Record<string, unknown> | null {
  if (header.length < 64) return null;
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset + 12 > header.length || ascii(header, peOffset, 4) !== "PE\0\0") return { pe_offset: peOffset, valid: false };
  const machine = header.readUInt16LE(peOffset + 4);
  const sections = header.readUInt16LE(peOffset + 6);
  return { pe_offset: peOffset, valid: true, machine, sections, timestamp: header.readUInt32LE(peOffset + 8) };
}

function parseElf(header: Buffer): Record<string, unknown> | null {
  if (header.length < 20) return null;
  return { class: header[4] === 1 ? 32 : header[4] === 2 ? 64 : "unknown", endian: header[5] === 1 ? "little" : header[5] === 2 ? "big" : "unknown", type: header.readUInt16LE(16), machine: header.readUInt16LE(18) };
}

function textDetails(sample: Buffer, filename: string, partial: boolean): { encoding: string; text: string; binary: boolean; json_valid?: boolean; delimiter?: string } {
  const ext = extensionOf(filename);
  const binary = { encoding: "binary", text: "", binary: true };
  const utf16 = utf16Bom(sample);
  let encoding = utf16 ?? "utf-8";
  let text: string;
  // An unfinished code point is allowed only at a sampling cut, never at EOF.
  if (utf16) {
    try {
      text = new TextDecoder(utf16, { fatal: true }).decode(sample.subarray(2), { stream: partial });
    } catch { return binary; }
    if (text.includes("\0")) return binary;
  } else {
    if (sample.includes(0)) return binary;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: partial });
    } catch {
      encoding = "windows-1252";
      text = new TextDecoder("windows-1252").decode(sample);
    }
  }
  text = text.replace(/^\uFEFF/, "");
  const result: { encoding: string; text: string; binary: boolean; json_valid?: boolean; delimiter?: string } = { encoding, text, binary: false };
  if (ext === ".json" && /^[\s]*[\[{]/.test(text)) {
    try { JSON.parse(text); result.json_valid = true; } catch { result.json_valid = false; }
  }
  if (ext === ".csv" || ext === ".tsv") {
    const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 5);
    const candidates = ext === ".tsv" ? ["\t"] : [",", ";", "\t"];
    let best = ","; let score = 0;
    for (const delimiter of candidates) {
      const counts = lines.map((line) => line.split(delimiter).length);
      const first = counts[0] ?? 0;
      if (counts.length > 1 && first > score && counts.every((count) => count === first)) { best = delimiter; score = first; }
    }
    result.delimiter = best;
  }
  return result;
}

async function pdfPageCount(buffer: Buffer): Promise<{ page_count: number | null; encrypted: boolean; error?: string }> {
  try {
    // pdf-lib parses the whole bounded buffer; callers cap this at 8 MiB.
    const loaded = await PDFDocument.load(buffer, { ignoreEncryption: false, updateMetadata: false });
    return { page_count: loaded.getPageCount(), encrypted: false };
  } catch (error) {
    const encrypted = error instanceof Error
      && (error.constructor.name === "EncryptedPDFError" || /is encrypted/i.test(error.message));
    return { page_count: null, encrypted, error: encrypted ? "encrypted_pdf" : "invalid_pdf" };
  }
}

export async function inspectArtifact(
  ctx: ToolContext,
  item: { path: string; expected_sha256?: string },
  options: ArtifactInspectOptions,
  signal: AbortSignal,
) {
  // Authorize before any metadata probe, preserving the requested leaf for link checks.
  const target = resolveToolTarget(ctx,{path:item.path,workspace:options.workspace,cwd:options.cwd},{mustExist:false});
  const beforeLstat = await lstat(target.absolute, { bigint: true });
  if (beforeLstat.isSymbolicLink()) throw new ToolError("Artifact inspection refuses symbolic links and junctions; inspect the target path explicitly", "symlink_not_supported");
  if (!beforeLstat.isFile()) throw new ToolError("Artifact path is not a regular file", "not_file");
  const handle = await open(target.absolute, "r");
  try {
    const start = await handle.stat({ bigint: true });
    if (versionOf(start as any) !== versionOf(beforeLstat as any)) throw new ToolError("File changed before inspection", "file_changed");
    if (!start.isFile()) throw new ToolError("Artifact path is not a regular file", "not_file");
    const sizeBig = start.size;
    if (sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new ToolError("Artifact is too large to inspect", "artifact_too_large");
    const size = Number(sizeBig);
    const version = versionOf(start as any);
    let header = await readRange(handle, 0, Math.min(HEADER_BYTES, size), signal);
    const detected = detectFormat(header, basename(target.absolute));
    const warnings = [...detected.warnings];
    const filename = basename(target.absolute);
    const suppressPreview = isSecretFile(filename) || target.display.split(/[\\/]/).some(isSecretFile)
      || item.path.split(/[\\/]/).some(isSecretFile) || (options.cwd ?? "").split(/[\\/]/).some(isSecretFile)
      || start.nlink > 1n;
    if (suppressPreview) warnings.push("Text previews are withheld for protected paths or multiply-linked files");
    let extensionMismatch = false;
    // Decide extension mismatch after ZIP/Office refinement.
    let format = detected;
    const metadata: Record<string, unknown> = {};
    if (detected.format === "jpeg" && size > header.length) {
      header = await readRange(handle, 0, Math.min(JPEG_HEADER_BYTES, size), signal);
    }

    if (detected.format === "zip") {
      try {
        const archive = await zipDetails(handle, size, options.maxArchiveEntries, signal);
        const office = mediaFromZipNames(archive.entries.map((entry) => entry.name));
        if (office) {
          format = { ...format, ...office, confidence: 0.98, evidence: [...format.evidence, `zip:${office.format}`] };
          warnings.push(...archive.warnings);
        } else {
          warnings.push(...archive.warnings);
        }
        metadata.archive = archive;
        if (office) metadata.office = { entry_count: archive.entry_count, entries: archive.entries.slice(0, 40).map((entry) => entry.name) };
      } catch (error) {
        if (error instanceof ToolError) {
          warnings.push(error.message);
          metadata.archive_error = error.code;
        } else throw error;
      }
    } else if (detected.format === "pdf") {
      if (size <= MAX_PDF_BYTES) {
        const buffer = await readRange(handle, 0, size, signal);
        const pdf = await pdfPageCount(buffer);
        metadata.pdf = pdf;
        if (pdf.error) warnings.push(pdf.error);
      } else {
        metadata.pdf = { page_count: null, error: "pdf_too_large_for_page_count" };
        warnings.push(`PDF page count skipped above ${MAX_PDF_BYTES} bytes`);
      }
    } else if (detected.format === "png") metadata.image = parsePng(header);
    else if (detected.format === "gif") metadata.image = parseGif(header);
    else if (detected.format === "webp") metadata.image = parseWebp(header);
    else if (detected.format === "jpeg") metadata.image = parseJpeg(header);
    else if (detected.format === "wav") metadata.media = parseWav(header, size);
    else if (detected.format === "pe") metadata.executable = parsePe(header);
    else if (detected.format === "elf") metadata.executable = parseElf(header);

    if (["mp3", "ogg", "flac", "mp4", "webm"].includes(detected.format)) {
      const available = Bun.which("ffprobe") !== null;
      metadata.media = {
        stream_details: "unavailable",
        ffprobe_on_path: available,
        reason: available ? "ffprobe found on PATH; bounded subprocess inspection is not implemented" : "ffprobe not found on PATH",
      };
      warnings.push(available ? "ffprobe found; stream inspection not implemented" : "ffprobe not found on PATH; container signature only");
    }

    extensionMismatch = hasExtensionMismatch(format.format, filename);
    if (extensionMismatch) warnings.push(`extension ${extensionOf(filename)} disagrees with detected ${format.format}`);
    let sample = header;
    if (options.previewBytes > 0 || ["json", "csv", "markdown", "text"].includes(detected.format)) {
      sample = await readRange(handle, 0, Math.min(Math.max(TEXT_SAMPLE_BYTES, options.previewBytes), size), signal);
    }
    const text = textDetails(sample, basename(target.absolute), sample.length < size);
    if (text.binary) warnings.push("Binary or malformed text; text preview is unavailable");
    if (["json", "csv", "markdown", "text"].includes(detected.format)) {
      metadata.text = {
        encoding: text.encoding,
        binary: text.binary,
        ...(text.json_valid !== undefined ? { json_preview_valid: text.json_valid } : {}),
        ...(text.delimiter ? { delimiter: text.delimiter } : {}),
      };
    }

    const expected = item.expected_sha256?.toLowerCase() ?? null;
    const mustHash = options.computeSha256 || !!expected;
    if (mustHash && size > options.maxHashBytes) {
      throw new ToolError(`File exceeds max_hash_bytes (${options.maxHashBytes}); provide a larger explicit limit or inspect metadata only`, "artifact_too_large");
    }
    const digest = mustHash ? await hashFile(handle, size, signal) : null;
    const end = await handle.stat({ bigint: true });
    const currentTarget = resolveToolTarget(ctx, {path:item.path,workspace:options.workspace,cwd:options.cwd}, {mustExist:false});
    const current = await lstat(currentTarget.absolute,{bigint:true}).catch(() => null);
    if (currentTarget.absolute !== target.absolute || !current || !current.isFile() || current.isSymbolicLink() || version !== versionOf(current as any)) throw new ToolError("Artifact path was replaced or changed during inspection", "file_changed");
    if (signal.aborted) throw new ToolError("Artifact inspection deadline expired", "timeout");
    if (version !== versionOf(end as any)) throw new ToolError("File changed during inspection; no checksum is reported", "file_changed");

    const previewable = ["text", "json", "csv", "markdown", "empty"].includes(detected.format)
      || (detected.format === "unknown" && text.encoding.startsWith("utf-16"));
    const previewText = options.previewBytes > 0 && previewable && !text.binary && !suppressPreview
      ? truncateUtf8(text.text, options.previewBytes)
      : null;
    const mismatch = expected !== null && digest !== null && expected !== digest;
    const inspection: ArtifactInspection = {
      path: target.display,
      absolute_path: target.absolute,
      filename: basename(target.absolute),
      size,
      birthtime: iso(start.birthtimeNs),
      mtime: iso(start.mtimeNs),
      ctime: iso(start.ctimeNs),
      version_token: version,
      format: {
        media_type: format.media_type, format: format.format, confidence: format.confidence,
        evidence: format.evidence,
        extension_mismatch: extensionMismatch || warnings.some((warning) => warning.includes("disagrees") || warning.includes("no matching recognized signature")),
      },
      metadata,
      verification: {
        metadata_checked: true,
        content_sampled: size > 0,
        sha256: digest,
        sha256_verified: digest !== null,
        expected_sha256: expected,
        expected_sha256_match: expected === null ? null : digest === expected,
      },
      preview: previewText === null ? null : {
        text: previewText, bytes: Buffer.byteLength(previewText),
        truncated: sample.length < size || Buffer.byteLength(previewText) < Buffer.byteLength(text.text),
        encoding: text.encoding, untrusted: true,
      },
      warnings: [...new Set(warnings)],
    };
    return { inspection, mismatch };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function render(items: Array<{ path: string; ok: boolean; inspection?: ArtifactInspection; error?: ReturnType<typeof errorPayload> }>): { text: string; truncated: boolean } {
  const lines = items.map((item) => {
    if (!item.ok || !item.inspection) return `## ${item.path} [error: ${item.error?.code ?? "error"}] ${item.error?.message ?? "inspection failed"}`;
    const value = item.inspection;
    const sha = value.verification.sha256 ? `sha256=${value.verification.sha256.slice(0, 16)}…` : "sha256=not-computed";
    const match = value.verification.expected_sha256_match === null ? "" : value.verification.expected_sha256_match ? " MATCH" : " MISMATCH";
    const warning = value.warnings.length ? ` warnings=${value.warnings.length}` : "";
    const header = `## ${value.path} | ${value.size} B | ${value.format.media_type} (${Math.round(value.format.confidence * 100)}%) | ${sha}${match} | version=${value.version_token.slice(0, 16)}…${warning}`;
    if (!value.preview) return header;
    const trunc = value.preview.truncated ? ", truncated" : "";
    return `${header}\n[untrusted text preview (${value.preview.bytes} B, ${value.preview.encoding}${trunc})]\n${value.preview.text}`;
  });
  let text = lines.join("\n");
  const truncated = Buffer.byteLength(text) > MAX_TEXT_BYTES;
  if (truncated) {
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      const bytes = Buffer.byteLength(line) + 1;
      if (used + bytes > MAX_TEXT_BYTES - 256) break;
      kept.push(line); used += bytes;
    }
    text = kept.join("\n") + `\n[text truncated; ${items.length - kept.length} items omitted; structured results retain all items]`;
  }
  return { text, truncated };
}

export const artifactInspectTool: ToolDef = {
  name: "artifact_inspect",
  title: "Inspect artifacts",
  description: "Inspect up to 12 explicitly selected files. Uses bounded header, archive and optional streaming SHA-256 evidence; metadata-only by default. Does not execute, extract or open files.",
  scope: "read",
  readOnly: true,
  schema: {
    workspace: z.string().optional(),
    cwd: z.string().max(4096).optional(),
    items: z.array(z.object({
      path: z.string().min(1).max(4096),
      expected_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    })).min(1).max(12),
    compute_sha256: z.boolean().default(false).describe("Stream and hash the complete file. Supplying expected_sha256 also enables hashing."),
    preview_bytes: z.number().int().min(0).max(8192).default(0).describe("Optional bounded UTF-8 preview. Zero means no content preview."),
    max_archive_entries: z.number().int().min(1).max(200).default(50),
    max_hash_bytes: z.number().int().min(1).max(4 * 1024 * 1024 * 1024).default(1024 * 1024 * 1024),
    timeout_ms: z.number().int().min(1000).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
  },
  async handler(args, ctx) {
    const items = args.items as Array<{ path: string; expected_sha256?: string }>;
    const paths = new Set<string>();
    for (const item of items) {
      if (paths.has(item.path)) throw new ToolError("Duplicate artifact paths are not allowed", "invalid_arguments");
      paths.add(item.path);
    }
    const deadline = performance.now() + (args.timeout_ms as number);
    const options: ArtifactInspectOptions = {
      workspace: args.workspace as string | undefined,
      cwd: args.cwd as string | undefined,
      computeSha256: args.compute_sha256 as boolean,
      previewBytes: args.preview_bytes as number,
      maxArchiveEntries: args.max_archive_entries as number,
      maxHashBytes: args.max_hash_bytes as number,
    };
    const results: Array<{ path: string; ok: boolean; inspection?: ArtifactInspection; error?: ReturnType<typeof errorPayload> }> = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        const item = items[i]!;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          results[i] = { path: item.path, ok: false, error: errorPayload(new ToolError("Artifact inspection deadline expired", "timeout"), true) };
          continue;
        }
        try {
          const output = await withTimeout((signal) => inspectArtifact(ctx, item, options, signal), remaining, "artifact " + item.path);
          if (output.mismatch) {
            results[i] = {
              path: item.path, ok: false, inspection: output.inspection,
              error: errorPayload(new ToolError("Expected SHA-256 does not match the actual file content", "checksum_mismatch"), true),
            };
          } else results[i] = { path: item.path, ok: true, inspection: output.inspection };
        } catch (error) {
          results[i] = { path: item.path, ok: false, error: errorPayload(error, true) };
        }
      }
    });
    await Promise.all(workers);
    const ordered = results.map((result) => ({ ...result, path: result.path }));
    const okCount = ordered.filter((result) => result.ok).length;
    // Keep every item and its verification evidence within a predictable aggregate budget.
    const bounded = ordered.map((entry,input_index) => {
      if (Buffer.byteLength(JSON.stringify(entry)) <= 8192) return {...entry,input_index};
      const i = entry.inspection;
      return {
        input_index,path:truncateUtf8(entry.path,512),path_truncated:Buffer.byteLength(entry.path)>512,ok:entry.ok,details_omitted:true,
        ...(entry.error ? {error:{...entry.error,message:truncateUtf8(entry.error.message,512)}} : {}),
        ...(i ? {inspection:{
          path:truncateUtf8(i.path,512),absolute_path:truncateUtf8(i.absolute_path,512),size:i.size,
          version_token:i.version_token,format:{media_type:i.format.media_type,format:i.format.format,confidence:i.format.confidence,extension_mismatch:i.format.extension_mismatch},
          verification:i.verification,warning_count:i.warnings.length,metadata_omitted:true,preview_omitted:i.preview!==null
        }}:{})
      };
    });
    const structured = {
      items: bounded,
      structured_truncated:bounded.some(item=>"details_omitted" in item),
      ok_count: okCount,
      error_count: ordered.length - okCount,
      metadata_only: ordered.filter((result) => result.ok && !result.inspection?.verification.sha256_verified).length,
      hashed: ordered.filter((result) => result.inspection?.verification.sha256_verified).length,
      concurrency: Math.min(CONCURRENCY, ordered.length),
      elapsed_ms: Math.max(0, Math.round(performance.now() - (deadline - (args.timeout_ms as number)))),
      text_truncated: false,
    };
    const { text, truncated } = render(ordered);
    structured.text_truncated = truncated;
    return { text, structured, isError: okCount === 0 };
  },
};

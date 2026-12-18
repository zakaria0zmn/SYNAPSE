export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  path: string | null;
  line: number | null;
  column: number | null;
  code: string | null;
}

export interface DiagnosticSummary {
  adapter: string;
  exit_code: number | null;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  tests: { passed: number | null; failed: number | null; skipped: number | null; total: number | null };
  parsed_lines: number;
  approximate: boolean;
  notes: string[];
}

const MAX_DIAGNOSTICS = 80;
const MAX_MESSAGE = 600;

function cleanPath(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/");
}

function addUnique(list: Diagnostic[], item: Diagnostic) {
  if (list.length >= MAX_DIAGNOSTICS) return;
  const key = `${item.severity}|${item.path ?? ""}|${item.line ?? ""}|${item.code ?? ""}|${item.message}`;
  if (list.some((entry) => `${entry.severity}|${entry.path ?? ""}|${entry.line ?? ""}|${entry.code ?? ""}|${entry.message}` === key)) return;
  list.push(item);
}

function message(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE).replace(/[\uD800-\uDBFF]$/, "");
}

function parseTests(text: string): DiagnosticSummary["tests"] {
  const read = (pattern: RegExp): number | null => {
    const match = pattern.exec(text);
    return match ? Number(match[1]) : null;
  };
  let passed = read(/\b(\d+)\s+passed\b/i);
  let failed = read(/\b(\d+)\s+failed\b/i);
  const skipped = read(/\b(\d+)\s+skipped\b/i);
  const total = read(/\b(\d+)\s+tests?\b/i);
  if (passed === null) passed = read(/Tests:\s+(?:\d+\s+failed,\s+)?(\d+)\s+passed/i);
  if (failed === null) failed = read(/Tests:\s+(\d+)\s+failed/i);
  return { passed, failed, skipped, total };
}

function genericDiagnostics(text: string, adapter: string): DiagnosticSummary {
  const errors: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const lines = text.split(/\r?\n/);
  const location = /^\s*(?<path>(?:[A-Za-z]:[\\/])?[^:\r\n]+?):(?<line>\d+)(?::(?<column>\d+))?(?::|\s+-\s+)\s*(?<severity>fatal error|error|warning)\s*(?<code>[A-Za-z]+\d*)?:?\s*(?<message>.*)$/i;
  const tsStyle = /^\s*(?<path>(?:[A-Za-z]:[\\/])?[^()\r\n]+?)\((?<line>\d+),(?<column>\d+)\):\s*(?<severity>error|warning)\s+(?<code>TS\d+):\s*(?<message>.*)$/i;
  for (const raw of lines) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    let match = tsStyle.exec(line) ?? location.exec(line);
    if (match?.groups) {
      const severity = /warning/i.test(match.groups.severity ?? "") ? "warning" : "error";
      const item: Diagnostic = {
        severity,
        message: message(match.groups.message ?? ""),
        path: cleanPath(match.groups.path ?? ""),
        line: Number(match.groups.line),
        column: match.groups.column ? Number(match.groups.column) : null,
        code: match.groups.code ?? null,
      };
      if (item.message) addUnique(severity === "error" ? errors : warnings, item);
      continue;
    }
    if (/\b(?:error|failed|failure)\b/i.test(line) && !/^\s*(?:at |#|\.\.\.)/.test(line)) {
      const item: Diagnostic = {
        severity: "error", message: message(line.replace(/^\s*(?:error|failed|failure)[:\s-]*/i, "")),
        path: null, line: null, column: null, code: null,
      };
      if (item.message) addUnique(errors, item);
    } else if (/\bwarning\b/i.test(line)) {
      const item: Diagnostic = {
        severity: "warning", message: message(line.replace(/^\s*warning[:\s-]*/i, "")),
        path: null, line: null, column: null, code: null,
      };
      if (item.message) addUnique(warnings, item);
    }
  }
  return {
    adapter,
    exit_code: null,
    errors,
    warnings,
    tests: parseTests(text),
    parsed_lines: lines.length,
    approximate: true,
    notes: [`${adapter} adapter uses deterministic line parsing; unmatched output is retained in the job.`],
  };
}

function cargoDiagnostics(text: string): DiagnosticSummary {
  const summary = genericDiagnostics(text, "cargo");
  const errors: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const lines = text.split(/\r?\n/);
  let pending: Diagnostic | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    const header = /^\s*(error|warning)(?:\[(?<code>[A-Za-z]+\d+)\])?:\s*(?<message>.+)$/i.exec(line);
    if (header) {
      pending = {
        severity: /warning/i.test(header[1]!) ? "warning" : "error",
        message: message(header.groups?.message ?? ""),
        path: null, line: null, column: null, code: header.groups?.code ?? null,
      };
      addUnique(pending.severity === "error" ? errors : warnings, pending);
      continue;
    }
    const location = /^\s*-->\s+(?<path>.+?):(?<line>\d+):(?<column>\d+)\s*$/.exec(line);
    if (location && pending) {
      pending.path = cleanPath(location.groups!.path!);
      pending.line = Number(location.groups!.line);
      pending.column = Number(location.groups!.column);
      pending = null;
    }
  }
  if (errors.length === 0 && warnings.length === 0) return { ...summary, adapter: "cargo" };
  return {
    ...summary,
    adapter: "cargo",
    errors: errors.length ? errors : summary.errors,
    warnings: warnings.length ? warnings : summary.warnings,
    tests: parseTests(text),
  };
}

function pythonDiagnostics(text: string): DiagnosticSummary {
  const base = genericDiagnostics(text, "python");
  const errors: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    const failed = /^\s*FAILED\s+(?<path>[^\s:]+)(?:::(?<test>[^\s]+))?\s*(?:-\s*(?<message>.*))?$/i.exec(line);
    if (failed?.groups) {
      addUnique(errors, {
        severity: "error", message: message(failed.groups.message || `${failed.groups.test ?? "test"} failed`),
        path: cleanPath(failed.groups.path ?? ""), line: null, column: null, code: failed.groups.test ?? null,
      });
      continue;
    }
    if (/^\s*E\s{2,}/.test(line)) {
      addUnique(errors, {
        severity: "error", message: message(line.replace(/^\s*E\s+/, "")),
        path: null, line: null, column: null, code: null,
      });
    }
  }
  return { ...base, adapter: "python", errors: errors.length ? errors : base.errors, warnings: warnings.length ? warnings : base.warnings, tests: parseTests(text) };
}

function javascriptDiagnostics(text: string): DiagnosticSummary {
  const base = genericDiagnostics(text, "javascript");
  const errors: Diagnostic[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    const fail = /^\s*\(fail\)\s+(?<message>.+)$/i.exec(line);
    if (fail) {
      addUnique(errors, {
        severity: "error", message: message(fail.groups!.message!), path: null, line: null, column: null, code: null,
      });
    }
    const fileErr = /^\s*(?<path>[^\s:]+\.(?:ts|tsx|js|jsx|mjs|cjs)):(?<line>\d+):(?<column>\d+)\s+-\s+(?:error|ERROR)\s+(?<message>.+)$/i.exec(line);
    if (fileErr?.groups) {
      addUnique(errors, {
        severity: "error", message: message(fileErr.groups.message!), path: cleanPath(fileErr.groups.path!),
        line: Number(fileErr.groups.line), column: Number(fileErr.groups.column), code: null,
      });
    }
  }
  return { ...base, adapter: "javascript", errors: errors.length ? errors : base.errors, tests: parseTests(text) };
}

export function parseDiagnostics(command: string, output: string, exitCode: number | null): DiagnosticSummary {
  const text = output.length > 512 * 1024 ? output.slice(-512 * 1024) : output;
  const lower = command.toLowerCase();
  let summary: DiagnosticSummary;
  if (/\bcargo\b/.test(lower)) summary = cargoDiagnostics(text);
  else if (/\b(?:pytest|python\s+-m\s+(?:pytest|unittest))\b/.test(lower)) summary = pythonDiagnostics(text);
  else if (/\b(?:bun|npm|pnpm|yarn)\b/.test(lower) && /\b(?:test|run)\b/.test(lower)) summary = javascriptDiagnostics(text);
  else if (/\b(?:cmake|ctest|ninja|make|msbuild|cl\.exe)\b/.test(lower) || /\btsc\b/.test(lower)) summary = genericDiagnostics(text, "build");
  else summary = genericDiagnostics(text, "generic");
  return {
    ...summary,
    exit_code: exitCode,
    notes: [...summary.notes, output.length > text.length ? "Only the final 512 KiB was scanned for diagnostics; the durable job retains the complete output." : "Diagnostics are derived from the durable job output."],
  };
}

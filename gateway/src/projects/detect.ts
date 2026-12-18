import { createHash } from "node:crypto";
import { lstat, open, readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { gitLogAt, gitRepoAt, gitStatusAt, gitTopLevelAt } from "../tools/git-inspect.ts";

export const PROJECT_DEFAULT_EXCLUDES = [
  ".git",
  ".hg",
  ".svn",
  ".vs",
  ".idea",
  ".vscode",
  ".next",
  ".nuxt",
  ".cache",
  ".gradle",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "__pycache__",
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "bin",
  "obj",
  "coverage",
  "data",
  "graphify-out",
  "venv",
  ".venv",
  "env",
  ".env.d",
];

const SECRET_FILE = /^(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|pfx|p12|kdbx)|credentials(?:\..*)?|secrets?(?:\..*)?|.*\.(?:sqlite|sqlite3|db|db-wal|db-shm))$/i;

export function isSecretFile(name: string): boolean {
  return SECRET_FILE.test(name);
}

export function normalizeExcludes(input: unknown): string[] {
  const values = Array.isArray(input) ? input : [];
  const out = new Set(PROJECT_DEFAULT_EXCLUDES);
  for (const raw of values.slice(0, 64)) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!trimmed || trimmed.length > 160 || trimmed.includes("\0")) continue;
    if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) continue;
    if (trimmed.split("/").some((part) => part === ".." || part === "")) continue;
    out.add(trimmed);
  }
  return [...out].sort();
}

export function excludedFromIndex(relPath: string, excludes: readonly string[]): boolean {
  const key = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const normalized = key(relPath.replace(/\\/g, "/"));
  const parts = normalized.split("/");
  return parts.some(isSecretFile) || excludes.some((value) => {
    const rule = key(value);
    return rule.includes("/") ? normalized === rule || normalized.startsWith(rule + "/") : parts.includes(rule);
  });
}

export function withinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !/^[a-zA-Z]:/.test(rel));
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function readTextFile(path: string, limit: number): Promise<{ text: string; bytes: number; truncated: boolean; sha256: string } | null> {
  let handle;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    // Never read an unbounded project file into memory. Read at most limit+1
    // bytes so truncation is detectable even if the file grows concurrently.
    const cap = Math.min(limit + 1, Math.max(info.size, 1));
    const buffer = Buffer.alloc(cap);
    handle = await open(path, "r");
    let total = 0;
    while (total < cap) {
      const read = await handle.read(buffer, total, cap - total, total);
      if (read.bytesRead === 0) break;
      total += read.bytesRead;
    }
    const truncated = info.size > limit || total > limit;
    const kept = buffer.subarray(0, Math.min(total, limit));
    const text = stripBom(kept.toString("utf8"));
    const bytes = Math.max(info.size, total);
    return {
      text,
      bytes,
      truncated,
      // Hash exactly the retained bytes; `truncated` identifies an excerpt hash.
      sha256: "sha256:" + createHash("sha256").update(kept).digest("hex"),
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function packageJson(root: string): Promise<Record<string, any> | null> {
  return readTextFile(join(root, "package.json"), 512 * 1024).then((file) => {
    if (!file) return null;
    try {
      return JSON.parse(file.text) as Record<string, any>;
    } catch {
      return null;
    }
  });
}

function onlyStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".rs": "Rust",
  ".py": "Python",
  ".pyi": "Python",
  ".cpp": "C++",
  ".cc": "C++",
  ".cxx": "C++",
  ".c": "C",
  ".h": "C/C++",
  ".hpp": "C++",
  ".hh": "C++",
  ".hxx": "C++",
  ".cs": "C#",
  ".go": "Go",
  ".java": "Java",
  ".kt": "Kotlin",
  ".kts": "Kotlin",
  ".swift": "Swift",
  ".rb": "Ruby",
  ".php": "PHP",
};

const IMPORTANT_DIR_ROLES: Record<string, string> = {
  src: "application source",
  source: "application source",
  app: "application entry points",
  apps: "applications",
  packages: "workspace packages",
  crates: "Rust crates",
  cmd: "command entry points",
  lib: "shared library code",
  include: "public headers",
  tests: "tests",
  test: "tests",
  spec: "tests",
  docs: "documentation",
  scripts: "automation scripts",
  tools: "developer tooling",
  bench: "benchmarks",
  benchmarks: "benchmarks",
  examples: "examples",
  site: "hosted site",
  "site-owner": "hosted owner connector",
  web: "web frontend",
  frontend: "web frontend",
  backend: "backend service",
  server: "server code",
  mobile: "mobile client",
  android: "Android client",
  ios: "iOS client",
  config: "configuration",
  public: "static assets",
  assets: "static assets",
};

function conventionalLanguageCounts() {
  return new Map<string, number>();
}

async function scanLanguageNames(root: string, excludes: readonly string[]): Promise<{
  languages: Array<{ name: string; files: number; evidence: string }>;
  files_seen: number;
  truncated: boolean;
}> {
  const counts = conventionalLanguageCounts();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let filesSeen = 0;
  let dirsSeen = 0;
  let truncated = false;
  while (queue.length > 0 && filesSeen < 800 && dirsSeen < 220) {
    const current = queue.shift()!;
    dirsSeen++;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesSeen >= 800) { truncated = true; break; }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (current.depth >= 4) continue;
        if (excludedFromIndex(relative(root, join(current.dir, entry.name)), excludes)) continue;
        queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (excludedFromIndex(relative(root, join(current.dir, entry.name)), excludes)) continue;
      const language = LANGUAGE_BY_EXTENSION[extname(entry.name).toLowerCase()];
      if (!language) continue;
      filesSeen++;
      counts.set(language, (counts.get(language) ?? 0) + 1);
    }
  }
  if (queue.length > 0) truncated = true;
  return {
    languages: [...counts.entries()]
      .map(([name, files]) => ({ name, files, evidence: "file extensions (name-only bounded scan)" }))
      .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name)),
    files_seen: filesSeen,
    truncated,
  };
}

function packageScriptCommand(packageManager: "bun" | "npm" | "pnpm" | "yarn", name: string): string {
  if (packageManager === "npm") return name === "test" || name === "start" ? `npm ${name}` : `npm run ${name}`;
  if (packageManager === "pnpm") return `pnpm run ${name}`;
  if (packageManager === "yarn") return `yarn ${name}`;
  return `bun run ${name}`;
}

interface CommandHint {
  name: string;
  command: string;
  source: string;
  confidence: "documented" | "configured" | "conventional";
  note: string;
}

function packageCommands(pkg: Record<string, any> | null, manager: "bun" | "npm" | "pnpm" | "yarn"): CommandHint[] {
  if (!pkg) return [];
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts as Record<string, unknown> : {};
  const wanted = ["build", "test", "lint", "format", "typecheck", "check", "dev", "start"];
  return wanted
    .filter((name) => typeof scripts[name] === "string")
    .map((name) => ({
      name,
      command: packageScriptCommand(manager, name),
      source: `package.json scripts.${name}`,
      confidence: "configured" as const,
      note: "Project-defined command; never run without bridge.exec authorization.",
    }));
}

function frameworkHints(packageDeps: Set<string>, cargoText: string, pyText: string): Array<{ name: string; evidence: string }> {
  const out: Array<{ name: string; evidence: string }> = [];
  const add = (name: string, evidence: string) => {
    if (!out.some((item) => item.name === name)) out.push({ name, evidence });
  };
  for (const [dep, framework] of [
    ["next", "Next.js"], ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"],
    ["hono", "Hono"], ["express", "Express"], ["fastify", "Fastify"], ["electron", "Electron"],
    ["vite", "Vite"], ["bun-types", "Bun"], ["@modelcontextprotocol/sdk", "Model Context Protocol SDK"],
  ] as const) {
    if (packageDeps.has(dep)) add(framework, `package.json dependency ${dep}`);
  }
  const cargo = cargoText.toLowerCase();
  for (const [dep, framework] of [["axum", "Axum"], ["actix-web", "Actix Web"], ["tauri", "Tauri"], ["bevy", "Bevy"], ["tokio", "Tokio"]] as Array<[string, string]>) {
    if (new RegExp(`(^|\\n)\\s*${dep}\\s*=`, "m").test(cargo)) add(framework, `Cargo.toml dependency ${dep}`);
  }
  const py = pyText.toLowerCase();
  for (const [dep, framework] of [["django", "Django"], ["flask", "Flask"], ["fastapi", "FastAPI"], ["pytest", "pytest"]] as Array<[string, string]>) {
    if (py.includes(dep)) add(framework, `Python manifest mentions ${dep}`);
  }
  return out;
}

function managerFor(rootNames: Set<string>, pkg: Record<string, any> | null): "bun" | "npm" | "pnpm" | "yarn" {
  if (rootNames.has("bun.lock") || rootNames.has("bun.lockb") || typeof pkg?.packageManager === "string" && pkg.packageManager.startsWith("bun")) return "bun";
  if (rootNames.has("pnpm-lock.yaml")) return "pnpm";
  if (rootNames.has("yarn.lock")) return "yarn";
  return "npm";
}

function cargoDescription(text: string): string | null {
  const match = /^\s*description\s*=\s*"([^"]+)"/m.exec(text);
  return match ? match[1]! : null;
}

function pyDescription(text: string): string | null {
  const match = /^\s*description\s*=\s*"([^"]+)"/m.exec(text);
  return match ? match[1]! : null;
}

function readmePurpose(text: string): string | null {
  const lines = stripBom(text).split(/\r?\n/);
  let inFence = false;
  const parts: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) { inFence = !inFence; continue; }
    if (inFence || !line) { if (parts.length > 0) break; else continue; }
    if (line.startsWith("#") || line.startsWith("!") || line.startsWith("[![") || line.startsWith("<") ||
        line.startsWith("---") || line.startsWith("|")) continue;
    parts.push(line);
    if (parts.join(" ").length >= 500) break;
  }
  const textOut = parts.join(" ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  return textOut ? textOut.slice(0, 600) : null;
}

async function openItems(root: string, excludes: readonly string[]): Promise<Array<{ path: string; heading: string; text: string }>> {
  const candidates = ["docs/ENGINEERING.md", "ENGINEERING.md", "docs/ROADMAP.md", "ROADMAP.md", "TODO.md"];
  const out: Array<{ path: string; heading: string; text: string }> = [];
  for (const rel of candidates) {
    if (out.length >= 12) break;
    if (excludedFromIndex(rel, excludes)) continue;
    const file = await readTextFile(join(root, rel), 1024 * 1024);
    if (!file) continue;
    const lines = file.text.split(/\r?\n/);
    let heading: string | null = null;
    let headingLevel = 0;
    for (const raw of lines) {
      const line = raw.trimEnd();
      const header = /^(#{1,6})\s+(.+)$/.exec(line);
      if (header) {
        const level = header[1]!.length;
        const title = header[2]!.trim();
        if (/known (?:defects|limitations|gaps)|remaining (?:work|limitations|gaps)|outstanding|still open|open items/i.test(title)) {
          heading = title;
          headingLevel = level;
        } else if (heading && level <= headingLevel) {
          heading = null;
        }
        continue;
      }
      if (!heading) continue;
      const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
      if (!bullet) continue;
      const text = bullet[1]!.replace(/\s+/g, " ").trim();
      if (!text || /^closed\b/i.test(text)) continue;
      out.push({ path: rel.replace(/\\/g, "/"), heading, text: text.slice(0, 400) });
      if (out.length >= 12) break;
    }
  }
  return out;
}

async function listDocs(root: string, rootEntries: Dirent[], excludes: readonly string[]): Promise<Array<{ path: string; bytes: number }>> {
  const out: Array<{ path: string; bytes: number }> = [];
  for (const name of ["README.md", "CONTRIBUTING.md", "CHANGELOG.md", "ARCHITECTURE.md", "SECURITY.md"]) {
    if (!rootEntries.some((entry) => entry.name === name && entry.isFile())) continue;
    try {
      const info = await stat(join(root, name));
      out.push({ path: name, bytes: info.size });
    } catch { /* vanished during detection */ }
  }
  const docsDir = rootEntries.find((entry) => entry.name === "docs" && entry.isDirectory());
  if (docsDir) {
    try {
      const entries = (await readdir(join(root, "docs"), { withFileTypes: true }))
        .filter((entry) => entry.isFile() && !excludedFromIndex("docs/" + entry.name, excludes) && /\.(?:md|txt)$/i.test(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 24);
      for (const entry of entries) {
        try {
          const info = await stat(join(root, "docs", entry.name));
          out.push({ path: `docs/${entry.name}`, bytes: info.size });
        } catch { /* vanished */ }
      }
    } catch { /* unreadable docs directory */ }
  }
  return out;
}

export interface ProjectSnapshot {
  schema_version: 1;
  purpose: { text: string; source: string; inferred: false } | null;
  languages: Array<{ name: string; files: number; evidence: string }>;
  frameworks: Array<{ name: string; evidence: string }>;
  important_dirs: Array<{ path: string; role: string | null; role_inferred: boolean }>;
  instructions: Array<{ path: string; bytes: number; sha256: string; excerpt: string; truncated: boolean; trust: "untrusted_project_content" }>;
  commands: CommandHint[];
  docs: Array<{ path: string; bytes: number }>;
  manifests: Array<{ path: string; bytes: number; kind: string }>;
  exclusions: string[];
  open_items: Array<{ path: string; heading: string; text: string }>;
  repo: Record<string, unknown>;
  language_scan: { files_seen: number; truncated: boolean };
  index: {
    schema_version: number;
    status: "not_indexed" | "indexed" | "partial" | "stale" | "error";
    updated_at: number | null;
    head: string | null;
    files: number;
    symbols: number;
    bytes: number;
    errors: string[];
    limits: Record<string, unknown>;
  };
  warnings: string[];
  observed_at: number;
}

export async function detectProject(root: string, requestedExcludes: unknown): Promise<ProjectSnapshot> {
  const exclusions = normalizeExcludes(requestedExcludes);
  const warnings: string[] = [];
  const rootEntries = (await readdir(root, { withFileTypes: true })).filter(entry => !excludedFromIndex(entry.name, exclusions));
  rootEntries.sort((a, b) => a.name.localeCompare(b.name));
  const rootNames = new Set(rootEntries.map((entry) => entry.name));
  const pkg = rootNames.has("package.json") ? await packageJson(root) : null;
  if (pkg === null && rootNames.has("package.json")) warnings.push("package.json could not be parsed; JavaScript command detection is incomplete.");

  const cargoFile = rootNames.has("Cargo.toml") ? await readTextFile(join(root, "Cargo.toml"), 512 * 1024) : null;
  const pyproject = rootNames.has("pyproject.toml") ? await readTextFile(join(root, "pyproject.toml"), 512 * 1024) : null;
  const requirements = rootNames.has("requirements.txt") ? await readTextFile(join(root, "requirements.txt"), 512 * 1024) : null;
  const cmakePresets = rootNames.has("CMakePresets.json") ? await readTextFile(join(root, "CMakePresets.json"), 512 * 1024) : null;

  const scan = await scanLanguageNames(root, exclusions);
  if (scan.truncated) warnings.push("Language detection reached its name-only scan limit; language counts are a lower bound.");

  const packageDeps = new Set<string>([
    ...Object.keys(pkg?.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}),
    ...Object.keys(pkg?.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}),
    ...Object.keys(pkg?.peerDependencies && typeof pkg.peerDependencies === "object" ? pkg.peerDependencies : {}),
  ]);
  const frameworks = frameworkHints(packageDeps, cargoFile?.text ?? "", `${pyproject?.text ?? ""}\n${requirements?.text ?? ""}`);

  const importantDirs = rootEntries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !exclusions.includes(entry.name) && !entry.name.startsWith("."))
    .slice(0, 24)
    .map((entry) => ({
      path: entry.name,
      role: IMPORTANT_DIR_ROLES[entry.name] ?? null,
      role_inferred: true,
    }));

  const manager = managerFor(rootNames, pkg);
  const commands: CommandHint[] = [...packageCommands(pkg, manager)];
  if (cargoFile) {
    commands.push(
      { name: "build", command: "cargo build", source: "Cargo.toml", confidence: "conventional", note: "Conventional Cargo command." },
      { name: "test", command: "cargo test", source: "Cargo.toml", confidence: "conventional", note: "Conventional Cargo command." },
      { name: "format-check", command: "cargo fmt --check", source: "Cargo.toml", confidence: "conventional", note: "Conventional Cargo command." },
      { name: "lint", command: "cargo clippy --all-targets", source: "Cargo.toml", confidence: "conventional", note: "Conventional Cargo command." },
    );
  }
  if (cmakePresets) {
    try {
      const parsed = JSON.parse(cmakePresets.text) as Record<string, any>;
      for (const preset of Array.isArray(parsed.configurePresets) ? parsed.configurePresets.slice(0, 4) : []) {
        if (typeof preset?.name === "string") commands.push({ name: `configure:${preset.name}`, command: `cmake --preset ${preset.name}`, source: "CMakePresets.json", confidence: "configured", note: "Preset command; never run without bridge.exec authorization." });
      }
      for (const preset of Array.isArray(parsed.buildPresets) ? parsed.buildPresets.slice(0, 4) : []) {
        if (typeof preset?.name === "string") commands.push({ name: `build:${preset.name}`, command: `cmake --build --preset ${preset.name}`, source: "CMakePresets.json", confidence: "configured", note: "Preset command; never run without bridge.exec authorization." });
      }
    } catch {
      warnings.push("CMakePresets.json could not be parsed.");
    }
  } else if (rootNames.has("CMakeLists.txt")) {
    commands.push({ name: "build", command: "cmake --build build", source: "CMakeLists.txt", confidence: "conventional", note: "Assumes an existing build directory; verify before execution." });
  }
  const pythonText = `${pyproject?.text ?? ""}\n${requirements?.text ?? ""}`.toLowerCase();
  if (pyproject || requirements) {
    if (pythonText.includes("pytest") || rootEntries.some((entry) => entry.name === "tests" && entry.isDirectory())) {
      commands.push({ name: "test", command: "python -m pytest", source: pyproject ? "pyproject.toml" : "requirements.txt", confidence: "conventional", note: "Conventional Python test command." });
    }
    if (pythonText.includes("ruff")) commands.push({ name: "lint", command: "ruff check .", source: "Python manifest", confidence: "conventional", note: "Python manifest mentions ruff." });
    if (pythonText.includes("mypy")) commands.push({ name: "typecheck", command: "mypy .", source: "Python manifest", confidence: "conventional", note: "Python manifest mentions mypy." });
  }
  if (rootEntries.some((entry) => /\.(?:sln|csproj)$/i.test(entry.name))) {
    commands.push(
      { name: "build", command: "dotnet build", source: ".NET project file", confidence: "conventional", note: "Conventional .NET command." },
      { name: "test", command: "dotnet test", source: ".NET project file", confidence: "conventional", note: "Conventional .NET command." },
    );
  }
  if (rootNames.has("go.mod")) {
    commands.push(
      { name: "build", command: "go build ./...", source: "go.mod", confidence: "conventional", note: "Conventional Go command." },
      { name: "test", command: "go test ./...", source: "go.mod", confidence: "conventional", note: "Conventional Go command." },
    );
  }
  const dedupedCommands = [...new Map(commands.map((command) => [command.command, command])).values()];

  const instructions: ProjectSnapshot["instructions"] = [];
  for (const rel of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) {
    if (excludedFromIndex(rel, exclusions)) continue;
    const file = await readTextFile(join(root, rel), 256 * 1024);
    if (!file) continue;
    instructions.push({
      path: rel,
      bytes: file.bytes,
      sha256: file.sha256,
      excerpt: file.text.slice(0, 6000),
      truncated: file.truncated || file.text.length > 6000,
      trust: "untrusted_project_content",
    });
  }

  const docs = await listDocs(root, rootEntries, exclusions);
  const manifests: Array<{ path: string; bytes: number; kind: string }> = [];
  const manifestNames = [
    "package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
    "Cargo.toml", "Cargo.lock", "pyproject.toml", "requirements.txt", "CMakeLists.txt", "CMakePresets.json",
    "go.mod", "go.sum", "Gemfile", "composer.json", "Directory.Build.props", "global.json",
  ];
  for (const name of manifestNames) {
    if (!rootNames.has(name)) continue;
    try {
      const info = await stat(join(root, name));
      manifests.push({ path: name, bytes: info.size, kind: basename(name).split(".").slice(1).join(".") || "manifest" });
    } catch { /* vanished */ }
  }
  for (const entry of rootEntries.filter((item) => /\.(?:sln|csproj|fsproj|vbproj)$/i.test(item.name)).slice(0, 8)) {
    try {
      const info = await stat(join(root, entry.name));
      manifests.push({ path: entry.name, bytes: info.size, kind: "dotnet-project" });
    } catch { /* vanished */ }
  }

  let purpose: ProjectSnapshot["purpose"] = null;
  if (typeof pkg?.description === "string" && pkg.description.trim()) {
    purpose = { text: pkg.description.trim().slice(0, 600), source: "package.json description", inferred: false };
  } else if (cargoFile && cargoDescription(cargoFile.text)) {
    purpose = { text: cargoDescription(cargoFile.text)!.slice(0, 600), source: "Cargo.toml description", inferred: false };
  } else if (pyproject && pyDescription(pyproject.text)) {
    purpose = { text: pyDescription(pyproject.text)!.slice(0, 600), source: "pyproject.toml description", inferred: false };
  }
  if (!purpose && rootNames.has("README.md")) {
    const readme = await readTextFile(join(root, "README.md"), 256 * 1024);
    if (readme) {
      const extracted = readmePurpose(readme.text);
      if (extracted) purpose = { text: extracted, source: "README.md first paragraph", inferred: false };
    }
  }

  const repo: Record<string, unknown> = { is_repo: false };
  try {
    const repoInfo = await gitRepoAt(root);
    const top = await gitTopLevelAt(root);
    const matches = resolve(top).toLowerCase() === resolve(root).toLowerCase();
    repo.is_repo = true;
    repo.root = top;
    repo.root_matches_project = matches;
    if (matches) {
      repo.branch = repoInfo.branch;
      repo.head = repoInfo.head;
      repo.head_state = repoInfo.head_state;
      const status = await gitStatusAt(root, 20);
      const log = await gitLogAt(root, 5);
      repo.status = {
        available: true,
        clean: status.clean,
        staged: status.staged,
        unstaged: status.unstaged,
        untracked: status.untracked,
        entries: status.entries,
        has_more: status.has_more,
      };
      repo.recent_commits = log.commits;
    } else {
      repo.branch = null;
      repo.head = null;
      repo.head_state = "outside_project";
      repo.metadata_limited = "Git repository root is above the registered project root; parent-repository metadata is not exposed.";
      repo.status = { available: false, reason: repo.metadata_limited };
      repo.recent_commits = [];
    }
  } catch (error) {
    repo.is_repo = false;
    repo.reason = error instanceof Error ? error.message : String(error);
  }

  return {
    schema_version: 1,
    purpose,
    languages: scan.languages,
    frameworks,
    important_dirs: importantDirs,
    instructions,
    commands: dedupedCommands,
    docs,
    manifests,
    exclusions,
    open_items: await openItems(root, exclusions),
    repo,
    language_scan: { files_seen: scan.files_seen, truncated: scan.truncated },
    index: { schema_version: 0, status: "not_indexed", updated_at: null, head: null, files: 0, symbols: 0, bytes: 0, errors: [], limits: {} },
    warnings,
    observed_at: Date.now(),
  };
}

export function projectNameFromRoot(root: string): string {
  const name = basename(root).replace(/[\u0000-\u001f]/g, "").trim();
  return (name || "project").slice(0, 120);
}

export function summarizePurpose(snapshot: ProjectSnapshot): string | null {
  return snapshot.purpose?.text ?? null;
}

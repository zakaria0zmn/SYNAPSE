import { accessSync, constants, statSync } from "node:fs";

export const EXEC_SHELLS = ["powershell", "pwsh", "cmd", "bash", "sh"] as const;
export type ExecShell = (typeof EXEC_SHELLS)[number];
export type LinuxShell = Extract<ExecShell, "bash" | "sh">;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Use standard OS-provided shells, not PATH lookups in a project workspace. */
export function linuxShellPath(
  shell: LinuxShell,
  canExecute: (path: string) => boolean = executable,
): string | undefined {
  return [`/bin/${shell}`, `/usr/bin/${shell}`].find(canExecute);
}

export function defaultExecShell(
  platform: NodeJS.Platform = process.platform,
  canExecute: (path: string) => boolean = executable,
): ExecShell {
  if (platform !== "linux") return "powershell";
  return linuxShellPath("bash", canExecute) ? "bash" : "sh";
}

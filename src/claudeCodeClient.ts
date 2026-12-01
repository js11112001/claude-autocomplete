import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompletionBackend, CompletionRequest, SYSTEM_PROMPT, buildUserPrompt, cleanCompletion } from "./common";

export class ClaudeCodeCompletionClient implements CompletionBackend {
  readonly kind = "claudeCode" as const;

  constructor(private binary: string, private model: string) {}

  complete(req: CompletionRequest): Promise<string> {
    const args = [
      "-p",
      "--output-format", "text",
      "--model", this.model,
      "--effort", req.effort,
      "--system-prompt", SYSTEM_PROMPT,
      "--tools", "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];

    return new Promise((resolve, reject) => {
      if (req.signal.aborted) return reject(new AbortError());
      const child = spawn(this.binary, args, { cwd: os.tmpdir(), windowsHide: true });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Claude Code took longer than 60s to respond."));
      }, 60_000);

      const onAbort = () => {
        child.kill();
        reject(new AbortError());
      };
      req.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Could not start Claude Code at "${this.binary}": ${err.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        req.signal.removeEventListener("abort", onAbort);
        if (req.signal.aborted) return;
        if (code !== 0) {
          reject(new ClaudeCodeError(code, (stderr || stdout).trim()));
          return;
        }
        resolve(cleanCompletion(stdout, req.prefix, req.suffix));
      });

      child.stdin.end(buildUserPrompt(req));
    });
  }
}

export class AbortError extends Error {
  constructor() {
    super("aborted");
  }
}

export class ClaudeCodeError extends Error {
  constructor(public code: number | null, public output: string) {
    super(`Claude Code exited with code ${code}: ${output.slice(0, 300)}`);
  }
}

export function findClaudeCodeBinary(configured: string): string | undefined {
  if (configured) return configured;

  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === "win32" ? [exe, "claude.cmd"] : [exe]) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const home = os.homedir();
  const extensionDirs = [".vscode", ".vscode-insiders", ".cursor", ".windsurf"].map((d) =>
    path.join(home, d, "extensions")
  );
  const localBins = [path.join(home, ".local", "bin", exe), path.join(home, ".claude", "local", exe)];
  for (const candidate of localBins) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const extDir of extensionDirs) {
    if (!fs.existsSync(extDir)) continue;
    const found = fs
      .readdirSync(extDir)
      .filter((n) => n.startsWith("anthropic.claude-code-"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((n) => path.join(extDir, n, "resources", "native-binary", exe))
      .find((p) => fs.existsSync(p));
    if (found) return found;
  }
  return undefined;
}

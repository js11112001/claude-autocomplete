import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompletionBackend, CompletionRequest, Effort, SYSTEM_PROMPT, buildUserPrompt, cleanCompletion } from "./common";

const WARM_IDLE_MS = 3 * 60_000;

interface WarmProcess {
  child: ChildProcessWithoutNullStreams;
  effort: Effort;
  failed: boolean;
  idleTimer: NodeJS.Timeout;
}

export class ClaudeCodeCompletionClient implements CompletionBackend {
  readonly kind = "claudeCode" as const;
  private warm?: WarmProcess;
  private disposed = false;

  constructor(private binary: string, private model: string) {}

  prewarm(effort: Effort) {
    if (this.disposed || (this.warm && this.isUsable(this.warm, effort))) return;
    this.discardWarm();
    const child = this.spawnProcess(effort);
    const warm: WarmProcess = {
      child,
      effort,
      failed: false,
      idleTimer: setTimeout(() => {
        if (this.warm === warm) this.discardWarm();
      }, WARM_IDLE_MS),
    };
    child.on("error", () => (warm.failed = true));
    child.on("exit", () => (warm.failed = true));
    this.warm = warm;
  }

  dispose() {
    this.disposed = true;
    this.discardWarm();
  }

  private isUsable(w: WarmProcess, effort: Effort) {
    return !w.failed && w.effort === effort && w.child.exitCode === null && !w.child.killed;
  }

  private discardWarm() {
    if (!this.warm) return;
    clearTimeout(this.warm.idleTimer);
    this.warm.child.kill();
    this.warm = undefined;
  }

  private takeProcess(effort: Effort): ChildProcessWithoutNullStreams {
    const w = this.warm;
    if (w && this.isUsable(w, effort)) {
      clearTimeout(w.idleTimer);
      this.warm = undefined;
      return w.child;
    }
    this.discardWarm();
    return this.spawnProcess(effort);
  }

  private spawnProcess(effort: Effort): ChildProcessWithoutNullStreams {
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--model", this.model,
      "--effort", effort,
      "--system-prompt", SYSTEM_PROMPT,
      "--tools", "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
    return spawn(this.binary, args, { cwd: os.tmpdir(), windowsHide: true });
  }

  complete(req: CompletionRequest): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (req.signal.aborted) return reject(new AbortError());
      const child = this.takeProcess(req.effort);
      setTimeout(() => this.prewarm(req.effort), 0);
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
        const result = parseResult(stdout);
        if (code !== 0 || !result || result.is_error || typeof result.result !== "string") {
          const detail = (typeof result?.result === "string" && result.result) || stderr || stdout;
          reject(new ClaudeCodeError(code, detail.trim()));
          return;
        }
        resolve(cleanCompletion(result.result, req.prefix, req.suffix));
      });

      const message = { type: "user", message: { role: "user", content: buildUserPrompt(req) } };
      child.stdin.end(JSON.stringify(message) + "\n");
    });
  }
}

interface ResultMessage {
  type: "result";
  is_error?: boolean;
  result?: unknown;
}

function parseResult(stdout: string): ResultMessage | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg && msg.type === "result") return msg as ResultMessage;
    } catch {
      continue;
    }
  }
  return undefined;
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

import * as vscode from "vscode";
import { CompletionBackend, Effort } from "./common";
import { AbortError, ClaudeCodeError } from "./claudeCodeClient";

const LIMIT_PAUSE_MS = 10 * 60_000;
const ANCHOR_CONTEXT_CHARS = 500;
export const AFTER_ACCEPT_COMMAND = "claudeAutocomplete.afterAccept";

interface LastSuggestion {
  uri: string;
  anchor: number;
  before: string;
  completion: string;
}

export class ClaudeInlineCompletionProvider implements vscode.InlineCompletionItemProvider {
  private cache = new Map<string, string>();
  private readonly cacheSize = 100;
  private inFlight?: AbortController;
  private lastErrorShown = 0;
  private pausedUntil = 0;
  private last?: LastSuggestion;

  constructor(
    private getBackend: () => Promise<CompletionBackend | undefined>,
    private status: StatusIndicator
  ) {}

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    const cfg = vscode.workspace.getConfiguration("claudeAutocomplete");
    if (!cfg.get<boolean>("enabled", true)) return;
    if (cfg.get<string[]>("disabledLanguages", []).includes(document.languageId)) return;
    if (document.uri.scheme === "output" || document.uri.scheme === "vscode-scm") return;

    const isAutomatic = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
    if (isAutomatic && !cfg.get<boolean>("autoTrigger", true)) return;
    if (isAutomatic && Date.now() < this.pausedUntil) return;
    if (context.selectedCompletionInfo) return;

    const rest = this.continuation(document, position);
    if (rest) return [makeItem(rest, position)];

    const { prefix, suffix } = getContext(
      document,
      position,
      cfg.get<number>("contextLinesBefore", 200),
      cfg.get<number>("contextLinesAfter", 60)
    );
    if (prefix.trim().length === 0) return;

    const line = document.lineAt(position.line).text;
    const charAfter = line.charAt(position.character);
    if (isAutomatic && /\w/.test(charAfter)) return;

    const cacheKey = `${document.uri}|${prefix.slice(-2000)}|${suffix.slice(0, 500)}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      if (cached) this.rememberLast(document, position, cached);
      return cached ? [makeItem(cached, position)] : undefined;
    }

    const effort = cfg.get<Effort>("effort", "low");
    const backend = await this.getBackend();
    backend?.prewarm?.(effort);

    if (isAutomatic) {
      await new Promise((r) => setTimeout(r, cfg.get<number>("debounceMs", 200)));
      if (token.isCancellationRequested) return;
    }

    if (!backend) {
      this.status.set("missing");
      if (!isAutomatic) this.showError(NOT_FOUND_MESSAGE, true);
      return;
    }

    this.inFlight?.abort();
    const controller = new AbortController();
    this.inFlight = controller;
    const sub = token.onCancellationRequested(() => controller.abort());

    this.status.set("loading");
    try {
      const completion = await backend.complete({
        languageId: document.languageId,
        fileName: vscode.workspace.asRelativePath(document.uri),
        prefix,
        suffix,
        effort,
        signal: controller.signal,
      });
      this.remember(cacheKey, completion);
      this.status.set("idle");
      if (token.isCancellationRequested || !completion) return;
      this.rememberLast(document, position, completion);
      return [makeItem(completion, position)];
    } catch (err) {
      this.handleError(err);
      return;
    } finally {
      sub.dispose();
      if (this.inFlight === controller) this.inFlight = undefined;
    }
  }

  clearCache() {
    this.cache.clear();
    this.last = undefined;
    this.pausedUntil = 0;
  }

  private rememberLast(document: vscode.TextDocument, position: vscode.Position, completion: string) {
    const anchor = document.offsetAt(position);
    this.last = { uri: document.uri.toString(), anchor, before: textBefore(document, anchor), completion };
  }

  private continuation(document: vscode.TextDocument, position: vscode.Position): string | undefined {
    const last = this.last;
    if (!last || last.uri !== document.uri.toString()) return;
    const offset = document.offsetAt(position);
    if (offset <= last.anchor) return;
    if (textBefore(document, last.anchor) !== last.before) return;
    const typed = document
      .getText(new vscode.Range(document.positionAt(last.anchor), position))
      .replace(/\r\n/g, "\n");
    if (typed.length >= last.completion.length || !last.completion.startsWith(typed)) return;
    return last.completion.slice(typed.length);
  }

  private remember(key: string, value: string) {
    if (this.cache.size >= this.cacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }

  private handleError(err: unknown) {
    if (err instanceof AbortError) {
      this.status.set("idle");
      return;
    }
    this.status.set("error");
    let message: string;
    if (err instanceof ClaudeCodeError && /limit|quota|429|overloaded/i.test(err.output)) {
      this.pausedUntil = Date.now() + LIMIT_PAUSE_MS;
      this.status.set("paused");
      message = "Claude usage limit reached. Automatic suggestions are paused for 10 minutes (Alt+\\ still works).";
    } else if (err instanceof ClaudeCodeError && /log ?in|auth|sign|credential/i.test(err.output)) {
      message = "Claude Code isn't signed in. Run `claude` in a terminal and log in, then try again.";
    } else if (err instanceof ClaudeCodeError) {
      message = `Claude Code failed: ${err.output.slice(0, 200)}`;
    } else {
      message = `Claude Autocomplete error: ${err instanceof Error ? err.message : String(err)}`;
    }
    console.error("[claude-autocomplete]", err);
    this.showError(message);
  }

  private showError(message: string, force = false) {
    if (force || Date.now() - this.lastErrorShown > 60_000) {
      this.lastErrorShown = Date.now();
      vscode.window.showWarningMessage(message);
    }
  }
}

export const NOT_FOUND_MESSAGE =
  "Claude Code not found. Install it (https://claude.com/claude-code), sign in, or set claudeAutocomplete.claudeCodePath.";

function makeItem(text: string, position: vscode.Position) {
  const item = new vscode.InlineCompletionItem(text, new vscode.Range(position, position));
  item.command = { command: AFTER_ACCEPT_COMMAND, title: "" };
  return item;
}

function textBefore(document: vscode.TextDocument, anchor: number) {
  const start = document.positionAt(Math.max(0, anchor - ANCHOR_CONTEXT_CHARS));
  return document.getText(new vscode.Range(start, document.positionAt(anchor)));
}

function getContext(doc: vscode.TextDocument, pos: vscode.Position, before: number, after: number) {
  const startLine = Math.max(0, pos.line - before);
  const endLine = Math.min(doc.lineCount - 1, pos.line + after);
  const prefix = doc.getText(new vscode.Range(new vscode.Position(startLine, 0), pos));
  const suffix = doc.getText(new vscode.Range(pos, doc.lineAt(endLine).range.end));
  return { prefix, suffix };
}

export class StatusIndicator {
  readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);

  constructor() {
    this.item.command = "claudeAutocomplete.toggle";
    this.set("idle");
    this.item.show();
  }

  set(state: "idle" | "loading" | "error" | "missing" | "paused" | "off") {
    const labels = {
      idle: ["$(sparkle) Claude", "Claude Autocomplete is on (click to turn off)"],
      loading: ["$(loading~spin) Claude", "Getting a suggestion from Claude..."],
      error: ["$(warning) Claude", "Last suggestion failed - see notification"],
      missing: ["$(warning) Claude", NOT_FOUND_MESSAGE],
      paused: ["$(watch) Claude", "Usage limit reached - automatic suggestions paused for 10 minutes"],
      off: ["$(circle-slash) Claude", "Claude Autocomplete is off (click to turn on)"],
    } as const;
    const [text, tooltip] = labels[state];
    this.item.text = text;
    this.item.tooltip = tooltip;
  }

  dispose() {
    this.item.dispose();
  }
}

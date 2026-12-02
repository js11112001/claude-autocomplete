import * as vscode from "vscode";
import { CompletionBackend } from "./common";
import { ClaudeCodeCompletionClient, findClaudeCodeBinary } from "./claudeCodeClient";
import { AFTER_ACCEPT_COMMAND, ClaudeInlineCompletionProvider, StatusIndicator } from "./provider";

export function activate(context: vscode.ExtensionContext) {
  const status = new StatusIndicator();
  let backend: CompletionBackend | undefined;

  const getBackend = async (): Promise<CompletionBackend | undefined> => {
    if (backend) return backend;
    const cfg = vscode.workspace.getConfiguration("claudeAutocomplete");
    const binary = findClaudeCodeBinary(cfg.get<string>("claudeCodePath", ""));
    if (binary) {
      backend = new ClaudeCodeCompletionClient(binary, cfg.get<string>("model", "haiku"));
    }
    return backend;
  };

  const provider = new ClaudeInlineCompletionProvider(getBackend, status);

  const refreshStatus = async () => {
    const enabled = vscode.workspace.getConfiguration("claudeAutocomplete").get("enabled", true);
    if (!enabled) return status.set("off");
    status.set((await getBackend()) ? "idle" : "missing");
  };
  void refreshStatus();

  context.subscriptions.push(
    status,
    { dispose: () => backend?.dispose?.() },
    vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, provider),

    vscode.commands.registerCommand("claudeAutocomplete.toggle", async () => {
      const cfg = vscode.workspace.getConfiguration("claudeAutocomplete");
      await cfg.update("enabled", !cfg.get("enabled", true), vscode.ConfigurationTarget.Global);
    }),

    vscode.commands.registerCommand(AFTER_ACCEPT_COMMAND, () => {
      if (!vscode.workspace.getConfiguration("claudeAutocomplete").get("autoTrigger", true)) return;
      setTimeout(() => vscode.commands.executeCommand("editor.action.inlineSuggest.trigger"), 30);
    }),

    vscode.commands.registerCommand("claudeAutocomplete.trigger", () =>
      vscode.commands.executeCommand("editor.action.inlineSuggest.trigger")
    ),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeAutocomplete")) {
        backend?.dispose?.();
        backend = undefined;
        provider.clearCache();
        void refreshStatus();
      }
    })
  );
}

export function deactivate() {}

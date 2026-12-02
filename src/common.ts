export type Effort = "low" | "medium" | "high";

export interface CompletionRequest {
  languageId: string;
  fileName: string;
  prefix: string;
  suffix: string;
  effort: Effort;
  signal: AbortSignal;
}

export interface CompletionBackend {
  readonly kind: "claudeCode";
  complete(req: CompletionRequest): Promise<string>;
  prewarm?(effort: Effort): void;
  dispose?(): void;
}

export const SYSTEM_PROMPT = `You are a code completion engine inside a code editor.
You receive a file with the marker <CURSOR/> showing where the user's cursor is.
Reply with ONLY the text that should be inserted at the cursor - no explanations, no markdown code fences, and do not repeat code that already appears before or after the cursor.
Prefer short, high-confidence completions: finish the current line or statement, or the current small block when the intent is clear.
Match the file's existing indentation, style and naming.
If nothing useful should be inserted, reply with an empty response.`;

export function buildUserPrompt(req: CompletionRequest): string {
  return `File: ${req.fileName}\nLanguage: ${req.languageId}\n\n${req.prefix}<CURSOR/>${req.suffix}`;
}

export function cleanCompletion(raw: string, prefix: string, suffix: string): string {
  let text = raw;

  const fence = text.match(/^\s*```[\w+-]*\r?\n([\s\S]*?)\r?\n?```\s*$/);
  if (fence) {
    text = fence[1];
  }
  text = text.replace("<CURSOR/>", "");

  const currentLine = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (currentLine.trim() && text.startsWith(currentLine)) {
    text = text.slice(currentLine.length);
  } else if (currentLine.length > 0 && !currentLine.trim()) {
    text = text.replace(/^[ \t]+/, "");
  }

  const suffixLine = suffix.split("\n")[0];
  if (suffixLine.trim() && text.endsWith(suffixLine)) {
    text = text.slice(0, -suffixLine.length);
  }

  return text.replace(/\s+$/, "");
}

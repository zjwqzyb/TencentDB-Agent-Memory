import { tool, jsonSchema } from "ai";
import type { LLMRunner } from "../types.js";

/** Runner capability is checked before sending any prompt to an ambient agent. */
export function requireToolOverrides(runner: LLMRunner): void {
  if (runner.supportsToolOverrides !== true) throw new Error("LLM_TOOL_OVERRIDE_UNSUPPORTED");
}

export function safeGenerationPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 255
    && !/^[/.\\]|[\\\u0000-\u001f\u007f:%]/.test(value)
    && value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("."));
}

export function safeSceneFilename(value: unknown): value is string {
  return safeGenerationPath(value) && !value.includes("/") && value.endsWith(".md");
}

/** A job-local capability view with NO filesystem or storage adapter reference. */
export class GenerationWorkspace {
  private readonly files: Map<string, string>;
  private readonly writes = new Set<string>();
  private sealed = false;

  constructor(inputs: ReadonlyMap<string, string>, private readonly canWrite: (key: string) => boolean) {
    this.files = new Map([...inputs].filter(([key]) => safeGenerationPath(key)));
  }

  hasWrite(key: string): boolean { return this.writes.has(key); }
  output(key: string): string | undefined { return this.writes.has(key) ? this.files.get(key) : undefined; }
  outputs(): Array<[string, string]> { return [...this.writes].map((key) => [key, this.files.get(key)!]); }
  seal(): void { this.sealed = true; }

  readonly tools = {
    read: tool({
      description: "Read an already loaded input or this job's output. No filesystem access.",
      inputSchema: jsonSchema<{ path: string }>({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
      execute: async ({ path }) => {
        if (this.sealed || !safeGenerationPath(path) || !this.files.has(path)) return JSON.stringify({ error: "FILE_NOT_IN_AUTHORIZED_INPUT" });
        return this.files.get(path)!;
      },
    }),
    write: tool({
      description: "Stage an allowed Markdown output for this generation. Runtime commits it after success.",
      inputSchema: jsonSchema<{ path: string; content: string }>({ type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] }),
      execute: async ({ path, content }) => {
        if (this.sealed || !safeGenerationPath(path) || !this.canWrite(path)) return JSON.stringify({ error: "OUTPUT_PATH_NOT_ALLOWED" });
        this.files.set(path, content);
        this.writes.add(path);
        return JSON.stringify({ success: true });
      },
    }),
    edit: tool({
      description: "Edit an allowed output within this job's memory view.",
      inputSchema: jsonSchema<{ path: string; edits: Array<{ oldText: string; newText: string }> }>({
        type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"] } } }, required: ["path", "edits"],
      }),
      execute: async ({ path, edits }) => {
        if (this.sealed || !safeGenerationPath(path) || !this.canWrite(path) || !this.files.has(path)) return JSON.stringify({ error: "OUTPUT_PATH_NOT_ALLOWED" });
        if (!edits.length) return JSON.stringify({ error: "EMPTY_EDITS" });
        let content = this.files.get(path)!;
        for (const edit of edits) {
          if (!edit.oldText || !content.includes(edit.oldText)) return JSON.stringify({ error: "EDIT_TARGET_NOT_FOUND" });
          content = content.replace(edit.oldText, () => edit.newText);
        }
        this.files.set(path, content);
        this.writes.add(path);
        return JSON.stringify({ success: true });
      },
    }),
  };
}

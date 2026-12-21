import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationWorkspace, safeSceneFilename } from "./generation-workspace.js";
import { SceneExtractor } from "./scene-extractor.js";
import { PersonaGenerator } from "../persona/persona-generator.js";
import { formatSceneBlock } from "./scene-format.js";
import { syncSceneIndex } from "./scene-index.js";
import { readProfileDocument, writeProfileDocument } from "./profile-document-io.js";
import { StandaloneLLMRunner } from "../../adapters/standalone/llm-runner.js";
import { MetricTrackingRunner } from "../report/metric-tracking-runner.js";
import { StorageAdapter, createScopedStorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { CompositeStorageBackend } from "../storage/composite-backend.js";

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(tmpdir(), "generation-boundary-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
const invoke = (tool: any, args: unknown) => tool.execute(args, { toolCallId: "test", messages: [] });

describe("job-local generation tools", () => {
  it.each(["../tenant/secret.md", "/tmp/secret.md", "..\\tenant\\secret.md", ".metadata/provenance/x.json", "_provenance/x.json", "scene_blocks/hidden.md", "scene_blocks-other/secret.md", "%2e%2e/secret.md"])("rejects reading %s outside loaded inputs", async (target) => {
    const workspace = new GenerationWorkspace(new Map([["scene_blocks/visible.md", "allowed"]]), (key) => key === "persona.md");
    expect(JSON.parse(await invoke(workspace.tools.read, { path: target }))).toHaveProperty("error");
    expect(JSON.parse(await invoke(workspace.tools.write, { path: target, content: "forged" }))).toHaveProperty("error");
    expect(JSON.parse(await invoke(workspace.tools.edit, { path: target, edits: [{ oldText: "x", newText: "y" }] }))).toHaveProperty("error");
    expect(workspace.outputs()).toEqual([]);
  });
  it("seals all tools on completion and never persists edits on failure", async () => {
    const workspace = new GenerationWorkspace(new Map([["a.md", "old"]]), safeSceneFilename);
    expect(await invoke(workspace.tools.read, { path: "a.md" })).toBe("old");
    await invoke(workspace.tools.edit, { path: "a.md", edits: [{ oldText: "old", newText: "$& literal" }] });
    workspace.seal();
    expect(JSON.parse(await invoke(workspace.tools.write, { path: "new.md", content: "late" }))).toHaveProperty("error");
    expect(workspace.outputs()).toEqual([["a.md", "$& literal"]]);
    const runner = { supportsToolOverrides: true, run: async (params: any) => {
      await invoke(params.tools.write, { path: "a.md", content: "partial" }); throw new Error("provider failed");
    } };
    expect((await new SceneExtractor({ dataDir: dir, config: {}, llmRunner: runner }).extract([{ content: "input", created_at: "" }])).success).toBe(false);
    await expect(fs.readFile(path.join(dir, "scene_blocks/a.md"))).rejects.toThrow();
  });
  it("fails closed for native/unknown runners before invoking the host", async () => {
    const runner = { run: vi.fn(async () => "") };
    expect((await new SceneExtractor({ dataDir: dir, config: {}, llmRunner: runner }).extract([{ content: "input", created_at: "" }])).error).toBe("LLM_TOOL_OVERRIDE_UNSUPPORTED");
    expect(await new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: runner }).generateLocalPersona()).toBe("failed");
    expect(runner.run).not.toHaveBeenCalled();
    expect(new MetricTrackingRunner(runner, () => undefined).supportsToolOverrides).toBe(false);
  });
  it("L3 exposes only loaded scenes and stages only a persona candidate", async () => {
    await fs.mkdir(path.join(dir, "scene_blocks"));
    await fs.mkdir(path.join(dir, ".metadata"));
    const scene = (updated: string, body: string) => formatSceneBlock({ created: updated, updated, summary: "safe summary", heat: 1 }, body);
    await fs.writeFile(path.join(dir, "scene_blocks/visible.md"), scene("2026-11-01T00:00:00Z", "VISIBLE"));
    await fs.writeFile(path.join(dir, "scene_blocks/hidden.md"), scene("2020-01-01T00:00:00Z", "HIDDEN_SECRET"));
    await fs.writeFile(path.join(dir, "persona.md"), "old persona");
    await fs.writeFile(path.join(dir, ".metadata/recall_checkpoint.json"), JSON.stringify({ last_persona_time: "2026-10-01T00:00:00Z" }));
    await syncSceneIndex(dir);
    const runner = { supportsToolOverrides: true, run: async (params: any) => {
      expect(params.storage).toBeUndefined(); expect(params.workspaceDir).toBeUndefined();
      expect(params.prompt).not.toContain("HIDDEN_SECRET");
      expect(await invoke(params.tools.read, { path: "scene_blocks/visible.md" })).toBe("VISIBLE");
      expect(JSON.parse(await invoke(params.tools.read, { path: "scene_blocks/hidden.md" }))).toHaveProperty("error");
      expect(JSON.parse(await invoke(params.tools.write, { path: "scene_blocks/visible.md", content: "changed" }))).toHaveProperty("error");
      await invoke(params.tools.write, { path: "persona.md", content: "new persona" }); return "";
    } };
    const generator = new PersonaGenerator({ dataDir: dir, config: {}, llmRunner: runner });
    expect(await generator.generateLocalPersona()).toBe("generated");
    expect(await fs.readFile(path.join(dir, "persona.md"), "utf8")).toBe("old persona");
    const { createPublicationRepository } = await import("../profile/publication.js");
    const state = await createPublicationRepository({ dataDir: dir }).read();
    expect(state!.candidates[generator.lastCandidateId!].documents["persona.md"]?.content).toContain("new persona");
    expect(state!.has_published).toBe(false);
    expect(await fs.readFile(path.join(dir, "scene_blocks/visible.md"), "utf8")).toContain("VISIBLE");
  });
  it("rejects local symlink profile reads and writes", async () => {
    await fs.mkdir(path.join(dir, "scene_blocks"));
    const foreign = path.join(dir, "foreign.txt");
    await fs.writeFile(foreign, "FOREIGN_SECRET");
    await fs.symlink(foreign, path.join(dir, "scene_blocks/link.md"));
    await fs.symlink(foreign, path.join(dir, "persona.md"));
    await expect(readProfileDocument(dir, undefined, "scene_blocks/link.md")).rejects.toThrow();
    await expect(writeProfileDocument(dir, undefined, "persona.md", "overwrite")).rejects.toThrow();
    expect(await syncSceneIndex(dir)).toEqual([]);
    expect(await fs.readFile(foreign, "utf8")).toBe("FOREIGN_SECRET");
  });
  it.each(["local", "scoped", "composite"])("rejects file and directory symlinks through the real %s adapter", async (kind) => {
    const profileDir = kind === "local" ? dir : path.join(dir, "profiles/a");
    await fs.mkdir(profileDir, { recursive: true });
    const local = new LocalStorageBackend(dir);
    const storage = kind === "local" ? new StorageAdapter(local)
      : kind === "scoped" ? createScopedStorageAdapter(new StorageAdapter(local), "profiles/a")
        : new StorageAdapter(new CompositeStorageBackend({ profileBackend: new LocalStorageBackend(profileDir), others: local }));
    const provenanceDir = path.join(dir, ".metadata/provenance");
    await fs.mkdir(provenanceDir, { recursive: true });
    const sidecar = path.join(provenanceDir, "scene.md");
    await fs.writeFile(sidecar, "RUNTIME_EVIDENCE");
    await fs.symlink(sidecar, path.join(profileDir, "persona.md"));
    await fs.symlink(provenanceDir, path.join(profileDir, "scene_blocks"));
    await expect(readProfileDocument(dir, storage, "persona.md")).rejects.toThrow("SYMLINK");
    await expect(writeProfileDocument(dir, storage, "persona.md", "forged")).rejects.toThrow("SYMLINK");
    await expect(readProfileDocument(dir, storage, "scene_blocks/scene.md")).rejects.toThrow("SYMLINK");
    await expect(writeProfileDocument(dir, storage, "scene_blocks/scene.md", "forged")).rejects.toThrow("SYMLINK");
    expect(await fs.readFile(sidecar, "utf8")).toBe("RUNTIME_EVIDENCE");
  });
});

it("actual Standalone HTTP tool calls cannot fall through to ambient files or storage", async () => {
  const bodies: any[] = [];
  const sidecar = path.join(dir, "runtime-provenance.json");
  await fs.writeFile(sidecar, "RUNTIME_SECRET");
  const requests = [
    ["read", { path: sidecar }], ["read", { path: "scene_blocks/hidden.md" }],
    ["write", { path: ".metadata/provenance/x.json", content: "forged" }],
    ["write", { path: sidecar, content: "forged" }],
    ["write", { path: "../scene_blocks-other/x.md", content: "forged" }],
    ["write", { path: "persona.md", content: "safe output" }],
  ] as const;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
    const first = !body.messages.some((message: any) => message.role === "tool");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "fixture", object: "chat.completion", created: 1, model: "fixture-model",
      choices: [{ index: 0, finish_reason: first ? "tool_calls" : "stop", message: first
        ? { role: "assistant", content: null, tool_calls: requests.map(([name, args], i) => ({ id: `call-${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }
        : { role: "assistant", content: "done" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const standalone = new StandaloneLLMRunner({ config: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "fixture-only", model: "fixture-model", timeoutMs: 3000 }, enableTools: true });
    const runner = new MetricTrackingRunner(standalone, () => undefined);
    expect(runner.supportsToolOverrides).toBe(true);
    const workspace = new GenerationWorkspace(new Map(), (key) => key === "persona.md");
    const ambient = { readFile: vi.fn(), writeFile: vi.fn() };
    await runner.run({ prompt: "Test bounded tool execution", taskId: "boundary-http", tools: workspace.tools, enableTools: true,
      workspaceDir: dir, storage: ambient as any });
    workspace.seal();
    expect(bodies).toHaveLength(2);
    const replies = bodies[1].messages.filter((message: any) => message.role === "tool").map((message: any) => JSON.parse(message.content));
    expect(replies.slice(0, 5).every((reply: any) => reply.error)).toBe(true);
    expect(replies[5]).toEqual({ success: true });
    expect(workspace.outputs()).toEqual([["persona.md", "safe output"]]);
    expect(await fs.readFile(sidecar, "utf8")).toBe("RUNTIME_SECRET");
    expect(ambient.readFile).not.toHaveBeenCalled(); expect(ambient.writeFile).not.toHaveBeenCalled();
    expect(JSON.stringify(bodies)).not.toContain("RUNTIME_SECRET");
    expect(bodies[0].tools.map((entry: any) => entry.function.name).sort()).toEqual(["edit", "read", "write"]);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

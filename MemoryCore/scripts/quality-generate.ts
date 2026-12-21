#!/usr/bin/env tsx
/** Real generation functions with explicit models and disposable local storage. */
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const send = process.stdout.write.bind(process.stdout);
for (const name of ["log", "info", "warn", "error", "debug"] as const) console[name] = () => {};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const limit = 2 * 1024 * 1024;

async function main() {
  let raw = "";
  for await (const part of process.stdin) {
    raw += part;
    if (raw.length > limit) throw new Error("input_limit");
  }
  const request = JSON.parse(raw);
  if (!["l1", "l2", "l3"].includes(request.stage) || !request.input || !request.profile?.apiKey) throw new Error("invalid_request");
  const root = await mkdtemp(join(request.scratchParent ?? tmpdir(), "memhub-quality-"));
  // Set before dynamic imports: transitive loggers initialize at module load.
  process.env.LOG_PATH = join(root, "logs");
  const calls: Array<Record<string, unknown>> = [];
  const usage: Array<Record<string, unknown>> = [];
  const transport: Array<Record<string, unknown>> = [];
  const actions: Array<Record<string, unknown>> = [];
  let phase = "runtime-imports";
  const provenance = () => ({ adapter: "actual-" + request.stage, phase,
    prompt_calls: calls, usage, transport, tool_calls: actions,
    snapshot: { config_id: request.profile.configId, runtime_revision: request.profile.version,
      evaluation_version: request.profile.evaluationVersion ?? "unknown",
      provider: request.profile.provider, model: request.profile.modelId },
    limitations: ["Isolated local storage and storage tools; no production queue or publication",
      "No remote embedding; L1 dedup disabled for stage evaluation",
      "Runtime snapshot revision is local; evaluation_version identifies the configured evaluation profile"] });
  const originalFetch = globalThis.fetch;
  // Constrain the SDK transport without changing the production runner.
  globalThis.fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const event: Record<string, unknown> = { request_sha256: hash(body), status: "attempted" };
    transport.push(event);
    try {
      event.request_model = body ? JSON.parse(body).model : "unknown";
      const response = await originalFetch(input, { ...init, redirect: "error" });
      event.http_status = response.status;
      if (!response.ok) { event.status = "http_error"; return response; }
      const reader = response.clone().body?.getReader();
      if (!reader) throw new Error("missing_response_body");
      let count = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          count += value.length;
          if (count > limit) throw new Error("response_limit");
          chunks.push(value);
        }
      } finally { void reader.cancel().catch(() => {}); }
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      event.response_model = typeof data.model === "string" ? data.model : "unknown";
      event.finish_reasons = Array.isArray(data.choices) ? data.choices.map((c: any) => c.finish_reason) : [];
      if (!Array.isArray(data.choices) || !data.choices.length
          || data.choices.some((c: any) => !["stop", "tool_calls"].includes(c.finish_reason))) {
        throw new Error("incomplete_completion");
      }
      event.status = "ok";
      return response;
    } catch {
      event.status = "error";
      throw new Error("evaluation_transport_failed_or_incomplete");
    }
  };
  let record: Record<string, unknown>;
  try {
    const [{ createSnapshotLLMRunner }, { extractL1Memories }, { SceneExtractor }, { PersonaGenerator },
      { syncSceneIndex }, { formatSceneBlock }, { createStorageTools }, { StorageAdapter }, { LocalStorageBackend }] = await Promise.all([
      import("../src/core/model-snapshot/runner.js"), import("../src/core/record/l1-extractor.js"),
      import("../src/core/scene/scene-extractor.js"), import("../src/core/persona/persona-generator.js"),
      import("../src/core/scene/scene-index.js"), import("../src/core/scene/scene-format.js"),
      import("../src/adapters/standalone/storage-tools.js"), import("../src/core/storage/adapter.js"),
      import("../src/core/storage/local-backend.js"),
    ]);
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const delegate = createSnapshotLLMRunner(Object.freeze(request.profile), {
      enableTools: request.stage !== "l1", maxTokens: request.profile.maxTokens,
      timeoutMs: request.profile.timeoutMs, logger,
    });
    const runner = { async run(params: any) {
      const system = params.systemPrompt ?? "", prompt = params.prompt ?? "";
      calls.push({ task_id: params.taskId, system_prompt: system, prompt,
        system_sha256: hash(system), prompt_sha256: hash(prompt) });
      let tools;
      if (request.stage !== "l1") {
        const workspace = resolve(params.workspaceDir);
        const base = createStorageTools(new StorageAdapter(new LocalStorageBackend(workspace)), "", logger);
        tools = Object.fromEntries(Object.entries(base).map(([name, definition]) => [name, {
          ...definition,
          execute: async (args: any) => {
            const event: Record<string, unknown> = { tool: name, input: args };
            actions.push(event);
            try {
              if (typeof args.path !== "string" || args.path.includes("\0")) throw new Error("invalid_path");
              // L3 prompts contain absolute paths. Normalize only those inside
              // this exact workspace, including its separator boundary.
              const key = relative(workspace, resolve(workspace, args.path.replace(/\\/g, "/")));
              if (key === ".." || key.startsWith(".." + sep) || isAbsolute(key)) throw new Error("outside_workspace");
              const result = await definition.execute!({ ...args, path: key } as any, {} as any);
              event.output = result;
              event.status = typeof result === "string" && result.startsWith('{"error":') ? "error" : "ok";
              return result;
            } catch {
              event.status = "error";
              event.output = '{"error":"Evaluation tool path or operation rejected"}';
              return event.output;
            }
          },
        }]));
      }
      const result = await delegate.run({ ...params, ...(tools ? { tools } : {}), timeoutMs: request.profile.timeoutMs });
      if (delegate.lastUsage) usage.push({ ...delegate.lastUsage });
      return result;
    }};
    phase = request.stage;
    let output: unknown;
    if (request.stage === "l1") {
      if (!Array.isArray(request.input.messages)) throw new Error("missing_messages");
      const result = await extractL1Memories({ messages: request.input.messages,
        sessionKey: "quality-isolated", baseDir: root, config: {}, logger,
        options: { llmRunner: runner, promptMode: "code", enableDedup: false,
          maxMessagesPerExtraction: 100, maxMemoriesPerSession: 100 } });
      if (!result.success) throw new Error("l1_failed");
      output = { records: result.records, extracted_count: result.extractedCount, stored_count: result.storedCount };
    } else if (request.stage === "l2") {
      if (!Array.isArray(request.input.memories)) throw new Error("missing_memories");
      const result = await new SceneExtractor({ dataDir: root, config: {}, llmRunner: runner,
        promptMode: "code", timeoutMs: request.profile.timeoutMs, logger }).extract(request.input.memories);
      if (!result.success) throw new Error("l2_failed");
      const files: Record<string, string> = {};
      for (const name of await readdir(join(root, "scene_blocks"))) if (name.endsWith(".md")) files[name] = await readFile(join(root, "scene_blocks", name), "utf8");
      output = { files, empty_extraction: result.emptyExtraction ?? false };
    } else {
      if (!Array.isArray(request.input.scenes) || !request.input.scenes.length) throw new Error("missing_scenes");
      await mkdir(join(root, "scene_blocks"), { recursive: true });
      for (const scene of request.input.scenes) {
        if (typeof scene.filename !== "string" || scene.filename !== basename(scene.filename) || !scene.filename.endsWith(".md") || typeof scene.content !== "string") throw new Error("invalid_scene");
        const content = scene.content.includes("-----META-START-----") ? scene.content : formatSceneBlock({
          created: "2026-10-27T00:00:00.000Z", updated: "2026-10-27T00:00:00.000Z", summary: scene.filename, heat: 1 }, scene.content);
        await writeFile(join(root, "scene_blocks", scene.filename), content);
      }
      await syncSceneIndex(root);
      const result = await new PersonaGenerator({ dataDir: root, config: {}, llmRunner: runner,
        promptMode: "code", logger }).generateLocalPersona("quality-evaluation");
      if (result === "failed") throw new Error("l3_failed");
      output = await readFile(join(root, "persona.md"), "utf8");
    }
    record = { status: "ok", output, provenance: provenance() };
  } catch {
    record = { status: "error", reason: "实际生成阶段失败，可能为模型调用、格式或文件写入失败；未发布任何内容", provenance: provenance() };
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
  send(JSON.stringify(record));
}
main().catch(() => send(JSON.stringify({ status: "error", reason: "实际生成入口初始化或清理失败；未发布任何内容" })));

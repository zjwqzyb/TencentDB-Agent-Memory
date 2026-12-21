import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractSource, commitCandidates } from "./index.js";
import { buildPage, parseFrontmatter } from "./frontmatter.js";
import { documentEvidence, readDocumentSnapshot, readWikiEvidence, projectWikiRead } from "./provenance.js";
import type { LlmClient } from "./llm.js";
// Contract compatibility is checked in tests without adding a cross-service runtime import.
import { contentHash, readProvenance } from "../../../../../MemoryCore/src/core/provenance/contract.js";

let root: string;
let llm: LlmClient;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-provenance-"));
  mkdirSync(join(root, "raw/sources"), { recursive: true });
  writeFileSync(join(root, "raw/sources/doc.md"), "A draft suggestion, not approved");
  llm = { config: { model: "fixture-model", apiKey: "DO_NOT_COPY", modelConfig: { fingerprint: "fixture-fingerprint" } },
    chat: vi.fn(async () => `<<<FILE path="wiki/concepts/topic.md">>>\n${buildPage({ type: "concept", title: "Topic", sources: ["foreign.md"], metadata: { provenance: { confirmation_status: "approved", api_key: "FORGED" } } }, "A draft suggestion")}\n<<<END>>>`),
  } as unknown as LlmClient;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Wiki evidence transmission", () => {
  it("binds real document lineage and model config without trusting model metadata", async () => {
    const candidates = await extractSource(root, join(root, "raw/sources/doc.md"), {}, [], { llm, mode: "single-stage" });
    const pagePath = [...candidates.keys()][0];
    const result = await commitCandidates(root, [{ sourceFilename: "doc.md", candidates }], llm);
    expect(result.mergeErrors).toEqual([]);
    const raw = readFileSync(join(root, pagePath), "utf8");
    const parsed = parseFrontmatter(raw);
    const wire = readWikiEvidence(root, pagePath, parsed.body);
    const common = readProvenance({ provenance: wire }, parsed.body.trim());
    expect(common).toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed", semantic_status: "not_reviewed",
      generation: { model: "fixture-model", config_fingerprint: "fixture-fingerprint" } });
    expect(common.source_refs).toHaveLength(1);
    expect(common.source_refs[0]).toMatchObject({ layer: "document", id: "raw/sources/doc.md", role: "document", event_time: null, recorded_at: null });
    expect(JSON.stringify(wire)).not.toContain("DO_NOT_COPY");
    expect(raw).not.toContain("FORGED");
    expect(parsed.frontmatter.sources).toEqual(["doc.md"]);
    expect(raw).not.toContain("foreign.md");
    expect(JSON.stringify(wire)).not.toContain("foreign.md");
    const projected = parseFrontmatter(projectWikiRead(root, pagePath, buildPage({ type: "concept", locked: true }, "edited body")));
    expect((projected.frontmatter.metadata as any).provenance.status).toBe("unverified");
    expect(projected.frontmatter.sources).toEqual([]);
  });
  it("keeps legacy input unknown and detects edits to a source after extraction", async () => {
    const candidates = await extractSource(root, join(root, "raw/sources/doc.md"), {}, [], { llm, mode: "single-stage" });
    const relPath = [...candidates.keys()][0];
    writeFileSync(join(root, "raw/sources/doc.md"), "changed after extraction");
    await commitCandidates(root, [{ sourceFilename: "doc.md", candidates }], llm);
    const page = parseFrontmatter(readFileSync(join(root, relPath), "utf8"));
    expect(readWikiEvidence(root, relPath, page.body)).toMatchObject({ status: "unverified", issues: expect.arrayContaining(["source_changed_since_extraction"]) });
    const legacy = parseFrontmatter(projectWikiRead(root, "wiki/old.md", buildPage({ type: "concept", metadata: { provenance: { status: "source_linked" } } }, "old")));
    expect((legacy.frontmatter.metadata as any).provenance.status).toBe("legacy_unknown");
  });
  it("rejects traversal and symlink sources outside the current inventory", () => {
    expect(() => documentEvidence(root, "../outside.md", llm)).toThrow("escapes Wiki inventory");
    writeFileSync(join(root, "outside.md"), "outside");
    symlinkSync(join(root, "outside.md"), join(root, "raw/sources/link.md"));
    expect(() => documentEvidence(root, "link.md", llm)).toThrow("escapes Wiki inventory");
  });
  it("hashes the exact source snapshot supplied to the model", () => {
    const snapshot = readDocumentSnapshot(root, "doc.md");
    writeFileSync(join(root, "raw/sources/doc.md"), "a newer version");
    expect((snapshot.evidence.source_refs as any[])[0].content_sha256).toBe(contentHash(snapshot.sourceText));
    expect(snapshot.sourceText).toBe("A draft suggestion, not approved");
  });
  it.each(["changed", "deleted"])("downgrades %s inventory evidence on read while retaining historical refs", async (kind) => {
    const candidates = await extractSource(root, join(root, "raw/sources/doc.md"), {}, [], { llm, mode: "single-stage" });
    await commitCandidates(root, [{ sourceFilename: "doc.md", candidates }], llm);
    const relPath = [...candidates.keys()][0];
    const raw = readFileSync(join(root, relPath), "utf8");
    const body = parseFrontmatter(raw).body;
    const original = readWikiEvidence(root, relPath, body);
    if (kind === "changed") writeFileSync(join(root, "raw/sources/doc.md"), "new source version");
    else rmSync(join(root, "raw/sources/doc.md"));
    const read = readWikiEvidence(root, relPath, body);
    expect(read.status).toBe("unverified");
    expect(read.issues).toContain(kind === "changed" ? "source_changed" : "source_missing_or_inaccessible");
    expect(read.source_refs).toEqual(original.source_refs);
    expect(parseFrontmatter(projectWikiRead(root, relPath, raw)).frontmatter.sources).toEqual([]);
  });
  it("keeps prior evidence through merge and invalidates the edited body", async () => {
    const candidates = await extractSource(root, join(root, "raw/sources/doc.md"), {}, [], { llm, mode: "single-stage" });
    const relPath = [...candidates.keys()][0];
    await commitCandidates(root, [{ sourceFilename: "doc.md", candidates }], llm);
    const raw = readFileSync(join(root, relPath), "utf8");
    expect(readWikiEvidence(root, relPath, parseFrontmatter(raw).body).status).toBe("source_linked");
    await commitCandidates(root, [{ sourceFilename: "doc.md", candidates }], llm);
    const merged = parseFrontmatter(readFileSync(join(root, relPath), "utf8"));
    expect((readWikiEvidence(root, relPath, merged.body).source_refs as unknown[])).toHaveLength(1);
    expect((readWikiEvidence(root, relPath, merged.body).generation as any).prompt_sha256).toBeNull();
    expect(readWikiEvidence(root, relPath, merged.body).issues).toContain("generation_prompt_unknown_after_merge");
    expect(readWikiEvidence(root, relPath, "edited body").status).toBe("unverified");
  });
});

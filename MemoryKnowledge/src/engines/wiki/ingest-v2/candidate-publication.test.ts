import { describe, expect, it } from "vitest";
import { publishWikiCandidate, publishWikiCandidateToProject, WikiCandidateStore } from "./candidate-publication.js";
import { commitCandidates } from "./index.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = { wiki_id: "wiki-a", team_id: "team-a", source_filename: "guide.md", page_path: "wiki/concepts/guide.md", source_fingerprint: "sha-a", content: "---\ntype: concept\ntitle: Guide\n---\nbody", actor_id: "agent-a" };
describe("WikiCandidateStore", () => {
  it("stages idempotently and keeps drafts out of formal visibility", () => {
    const store = new WikiCandidateStore({ team_id: "team-a", id: () => "1" });
    const provenance = { status: "source_linked", source_refs: [{ id: "raw/sources/guide.md" }], issues: [] };
    const one = store.stage({ ...base, provenance });
    const two = store.stage({ ...base, provenance });
    expect(two.candidate_id).toBe(one.candidate_id);
    expect(store.isFormallyVisible(one.candidate_id)).toBe(false);
  });
  it("does not turn unknown source evidence into a validated page", () => {
    const store = new WikiCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, provenance: { status: "legacy_unknown", source_refs: [], issues: [] } });
    expect(store.validate(row.candidate_id, "reviewer", "source not mounted").status).toBe("draft");
    expect(() => store.publish(row.candidate_id, "reviewer", "publish")).toThrow("NOT_VALIDATED");
  });

  it("keeps malformed generated pages unvalidated", () => {
    const store = new WikiCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, content: "generated body", provenance: { status: "source_linked", source_refs: [{}], issues: [] } });
    expect(row.validation.issues).toContain("format_invalid");
    expect(store.validate(row.candidate_id, "reviewer", "format failed").status).toBe("draft");
  });

  it("rejects candidate paths and source references that escape the Wiki", () => {
    const store = new WikiCandidateStore({ team_id: "team-a" });
    expect(() => store.stage({ ...base, page_path: "../outside.md", provenance: { status: "source_linked", source_refs: [{}], issues: [] } })).toThrow("PATH_INVALID");
    expect(() => store.stage({ ...base, source_filename: "../outside.md", provenance: { status: "source_linked", source_refs: [{}], issues: [] } })).toThrow("SOURCE_INVALID");
  });
  it("requires team scope and preserves withdraw after publish", () => {
    const store = new WikiCandidateStore({ team_id: "team-a" });
    expect(() => store.stage({ ...base, team_id: "team-b", provenance: { status: "source_linked", source_refs: [{}], issues: [] } })).toThrow("TEAM_MISMATCH");
    const row = store.stage({ ...base, provenance: { status: "source_linked", source_refs: [{}], issues: [] } });
    store.validate(row.candidate_id, "reviewer", "checked");
    store.publish(row.candidate_id, "reviewer", "approved");
    expect(store.withdraw(row.candidate_id, "reviewer", "revoked").status).toBe("withdrawn");
    expect(store.isFormallyVisible(row.candidate_id)).toBe(false);
  });

  it("reloads candidate state and history after process reconstruction", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-candidates-persist-"));
    try {
      const path = join(dir, "candidates.json");
      const first = new WikiCandidateStore({ team_id: "team-a", storage_path: path, id: () => "persisted" });
      const row = first.stage({ ...base, provenance: { status: "source_linked", source_refs: [{}], issues: [] } });
      first.validate(row.candidate_id, "reviewer", "checked");
      const second = new WikiCandidateStore({ team_id: "team-a", storage_path: path });
      expect(second.get(row.candidate_id)?.history).toHaveLength(2);
      expect(second.list({ team_id: "team-a" })).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not call the formal writer before Wiki validation", async () => {
    const store = new WikiCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, provenance: { status: "source_linked", source_refs: [{}], issues: [] } });
    let applied = 0;
    await expect(publishWikiCandidate(store, row.candidate_id, "reviewer", "publish", () => { applied++; })).rejects.toThrow("NOT_VALIDATED");
    store.validate(row.candidate_id, "reviewer", "checked");
    expect((await publishWikiCandidate(store, row.candidate_id, "reviewer", "publish", () => { applied++; })).status).toBe("published");
    expect(applied).toBe(1);
  });

  it("publishes a reviewed candidate to a safe Wiki page and rebuilds the index", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-publish-"));
    try {
      const store = new WikiCandidateStore({ team_id: "team-a" });
      const row = store.stage({ ...base, provenance: { status: "source_linked", source_refs: [{ id: "raw/sources/guide.md" }], issues: [] }, content: "---\ntype: concept\ntitle: Guide\ndescription: Reviewed guide\n---\nbody" });
      store.validate(row.candidate_id, "reviewer", "checked");
      const result = await publishWikiCandidateToProject(store, row.candidate_id, "reviewer", "approved", root);
      expect(result.status).toBe("published");
      expect(existsSync(join(root, "wiki/concepts/guide.md"))).toBe(true);
      expect(existsSync(join(root, "wiki/index.md"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stages ingest output without writing a page or formal index", async () => {
    const root = mkdtempSync(join(tmpdir(), "wiki-candidate-"));
    try {
      const store = new WikiCandidateStore({ team_id: "team-a", id: () => "2" });
      const result = await commitCandidates(root, [{ sourceFilename: "guide.md", candidates: new Map([["wiki/concepts/guide.md", "---\ntype: concept\ntitle: Guide\n---\nbody"]]) }], undefined, {
        candidateStore: store,
        candidateContext: { wiki_id: "wiki-a", team_id: "team-a", actor_id: "agent-a" },
      });
      expect(result.written).toEqual([]);
      expect(result.candidate_ids).toHaveLength(1);
      expect(existsSync(join(root, "wiki/concepts/guide.md"))).toBe(false);
      expect(existsSync(join(root, "wiki/index.md"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps unrelated candidates when one candidate stage fails", async () => {
    const staged: string[] = [];
    const result = await commitCandidates("/tmp/wiki-candidate-partial", [{ sourceFilename: "guide.md", candidates: new Map([
      ["wiki/concepts/good.md", "good"], ["wiki/concepts/bad.md", "bad"],
    ]) }], undefined, {
      candidateStore: { stage(input: { page_path: string }) { if (input.page_path.endsWith("bad.md")) throw new Error("candidate store timeout"); staged.push(input.page_path); return { candidate_id: "good-1" }; } } as any,
      candidateContext: { wiki_id: "wiki-a", team_id: "team-a", actor_id: "agent-a" },
    });
    expect(staged).toEqual(["wiki/concepts/good.md"]);
    expect(result.mergeErrors).toHaveLength(1);
    expect(result.mergeErrors[0].error).toContain("timeout");
  });
});

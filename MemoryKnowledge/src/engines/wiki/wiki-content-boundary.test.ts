import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWikiSourceManager } from "./manager.js";
import { WikiService } from "../../store/wiki-service.js";
import { resolveWikiContentPath } from "./ingest-v2/safe-path.js";

let root: string;
let project: string;
let manager: ReturnType<typeof createWikiSourceManager>;
let service: WikiService;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-content-boundary-"));
  service = new WikiService({ dataRoot: root, store: { getWiki: () => ({ status: "ready" }) } as any, worker: async () => {} });
  project = service.dirFor("svc", "team", "wiki");
  for (const dir of ["wiki", "wiki2", "raw/sources", "raw2", "_provenance"]) mkdirSync(join(project, dir), { recursive: true });
  writeFileSync(join(project, "wiki/valid.md"), "---\ntype: concept\ntitle: Valid\n---\nAllowed page");
  writeFileSync(join(project, "raw/sources/valid.md"), "Allowed source");
  writeFileSync(join(project, "wiki2/secret.md"), "WIKI2_SECRET");
  writeFileSync(join(project, "raw2/secret.md"), "RAW2_SECRET");
  writeFileSync(join(project, "_provenance/secret.json"), "SIDECAR_SECRET");
  symlinkSync(join(project, "_provenance/secret.json"), join(project, "wiki/link.md"));
  symlinkSync(join(project, "_provenance"), join(project, "wiki/linked-dir"));
  symlinkSync(join(project, "_provenance/secret.json"), join(project, "raw/sources/link.md"));
  manager = createWikiSourceManager(join(root, "manager"));
  manager.register({ name: "test", path: project });
});
afterEach(() => { manager.remove("test"); rmSync(root, { recursive: true, force: true }); });

it.each(["../wiki2/secret.md", "wiki/../wiki2/secret.md", "wiki/../../_provenance/secret.json", "wiki/link.md", "wiki/linked-dir/secret.json", "raw/../raw2/secret.md", "raw/sources/../../_provenance/secret.json", "raw/sources/link.md", "raw/other.md", "_provenance/secret.json", "/tmp/secret.md", "wiki/..\\wiki2\\secret.md"])("manager blocks %s", (ref) => {
  expect(manager.readPage("test", ref)).toBeNull();
});
it("content resolver refuses sibling paths, symlinks and sidecars for reads and writes", () => {
  for (const key of ["wiki/link.md", "wiki/linked-dir/new.md", "wiki/../wiki2/secret.md", "raw/sources/link.md", "_provenance/secret.json"]) {
    expect(resolveWikiContentPath(project, key)).toBeNull();
    expect(resolveWikiContentPath(project, key, true)).toBeNull();
  }
  expect(resolveWikiContentPath(project, "wiki/new/page.md", true)).toBeTruthy();
  expect(service.pageRead("svc", "team", "wiki", "link")).toBeNull();
  expect(service.rawRead("svc", "team", "wiki", "link.md")).toBeNull();
  expect(service.pageWrite("svc", "team", "wiki", "link.md", "forged")).toBe("invalid_path");
  expect(service.pageWrite("svc", "team", "wiki", "../_provenance/secret.json", "forged")).toBe("invalid_path");
  expect(service.rawWrite("svc", "team", "wiki", "link.md", "forged")).toBe("invalid_path");
  expect((service as any).resolvePageRef(project, "linked-dir/new.md", { allowMissing: true })).toBeNull();
  expect((service as any).resolveRawPath(join(project, "raw/sources"), "link.md")).toBeNull();
  expect(service.pageLs("svc", "team", "wiki")!.map((page) => page.path).join(" ")).not.toContain("link");
  expect(readFileSync(join(project, "_provenance/secret.json"), "utf8")).toBe("SIDECAR_SECRET");
});
it("retains ordinary page IDs and authorized raw source reads", () => {
  expect(manager.readPage("test", "valid")).toContain("Allowed page");
  expect(manager.readPage("test", "raw/sources/valid.md")).toBe("Allowed source");
  expect(service.pageRead("svc", "team", "wiki", "valid")).toContain("Allowed page");
  expect(service.rawRead("svc", "team", "wiki", "valid.md")).toBe("Allowed source");
});

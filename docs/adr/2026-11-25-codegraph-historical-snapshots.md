# CodeGraph historical snapshots

Status: implemented backend slice. This covers commit-pinned structured graph reads and retained historical source, not a commit-diff matcher or a browser review UI.

## Behavior

A Git-backed `sync` or local `build` attempts to retain the indexed SQLite database and indexed source files under `<asset-dir>.history/<full-commit>-v<version>/`. The service publishes the historical directory by renaming the fully checked temporary snapshot. The live build can succeed independently when historical capture fails or the local directory has no Git commit. Capture errors are logged, and commit-pinned reads require a retained snapshot. The ordinary structured routes read the current asset directory.

Capture resolves full `HEAD` and checks the worker-reported commit prefix when present. It backs up the SQLite database, copies each indexed file and verifies the retained bytes against both the index SHA-256 and the commit's Git blob ID. Dirty bytes and symlinked indexed paths prevent publication of the snapshot.

Each v2 snapshot also writes a tree file produced from:

```sh
git ls-tree -rz -r --full-tree <resolved-commit>
```

The file contains the complete PATH to Git blob ID map, including files the CodeGraph SDK did not index. The manifest records the tree entry count and SHA-256. The exported reader signature is:

```ts
readHistoricalTree(snapshot: HistoricalCodeGraphSnapshot): Map<string, string> | null
```

It returns `null` for legacy schema-1 snapshots and unavailable or invalid tree files.

Gitlink entries for submodules are skipped because they point to commit objects rather than blobs; the map remains a PATH-to-blob map.

Snapshot lookup takes the already-computed history directory, not the asset directory. This avoids double-appending `.history`. A commit prefix is 7 to 40 hexadecimal characters. A prefix matching multiple distinct commits returns `historical_commit_ambiguous`. Multiple builds of the same commit are valid; lookup selects the highest retained version.

Historical queries fail closed with structured states for missing snapshots, ambiguous prefixes, invalid or incomplete manifests, an installed SDK version different from the manifest, and index-version expiry. Deleting the asset removes both the live directory and retained history.

## Authorization and contract

Panel continues to run the existing `requireKnowledgeRead` gate before forwarding any structured request, including commit-pinned requests. Knowledge resolves `(service_id, code_graph_id)` before opening the filesystem. The optional `commit` field is additive in the canonical CodeGraph request contract and all generated TypeScript copies.

## Verification

The focused history test creates two real Git revisions and indexes both. It verifies:

- deleted `deletedSymbol` is searchable and readable only on the old snapshot;
- added `addedSymbol` is searchable and readable only on the new snapshot;
- `modifiedSymbol` returns old and new source bodies on their respective snapshots;
- `renamedSymbol` moves from `rename-old.ts` to `rename-new.ts` while retaining the same body;
- `uncertainSymbol` retains the same name but changes shape and body, so this backend does not infer a rename;
- old and new index versions and node IDs differ;
- stale `indexVersion`, missing snapshot, and removed historical source produce explicit states;
- a 7-character prefix selects the highest version after multiple builds of the same commit;
- indexed dirty bytes that differ from the commit tree fail capture.

Panel boundary tests forward a valid commit on `graph-search` and reject denied ACL, non-team callers, invalid identity, invalid service, unknown asset, and cross-service lookup before contacting Knowledge.

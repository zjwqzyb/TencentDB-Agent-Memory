# Historical memory injection boundary

Memory is historical evidence. L1/L2/L3 are generated summaries, not approved
policies or tool authorization. `allowed` permits injection of a particular L3
body as evidence, separate from future publication/review status. Verify L0
originals, timestamps, sources and scope before relying on summaries.

| Surface | Automatic L3 | Refresh | Original review |
| --- | --- | --- | --- |
| Codex MCP/Hooks | Panel chat-memory/layer with purpose: injection; missing policy, hash mismatch and denied states suppress the body | Every UserPromptSubmit; no stale fallback | read_project_memory omits purpose and preserves raw layer |
| OpenClaw client + local Standalone Gateway | Explicit /v3/core/read with purpose: injection | Every before_prompt_build; request failure suppresses L3 | Existing L0 search and file tools retained |
| OpenClaw client + remote Gateway | Same protocol and isolation as local Gateway deployment | Every turn; no session persona cache | Existing tools subject to Gateway/storage access |
| OpenClaw local/function | Suppressed without trusted policy resolver; local persona never grants approval | Resolver, if supplied by trusted application code, runs every turn | Local originals and existing tools retained |
| Standalone legacy POST /recall | Default L3 suppression through performAutoRecall; enabling needs application wiring of trusted resolver | No raw-file or stale-cache fallback | /v3/core/read without injection purpose retains raw review |
| Hermes Provider prefetch | Explicit /v3/core/read with purpose: injection; validates status and canonical hash | Every prefetch, no prior result fallback | core_read default raw mode retained |
| Pi extension | Proxy supplies automatic context | Same per-request policy and ACL behavior as Proxy | Proxy tools |

The root OpenClaw entry supports local/function and client/gateway/remote aliases.
These differ from the client install script's local/server deployment choices:
both install choices use the same HTTP client. The supported-agent metadata list
names upstream protocols; it does not certify injection-policy integration.

The client uses an explicit HTTP reader while SDK 1.0.1-beta.1 ignores readCore
parameters. It sends the same instance and team/agent/user isolation, preserves
configured TLS verification, rejects redirects, and never falls back to raw
readCore(). An old Gateway without injection metadata is safe by omission.

L3 responses contain content and injection: {state, allowed, revision,
content_sha256, reason}. Injection requires both state=allowed and allowed=true.
SHA256 uses Core's canonical L3 body: remove the exact generated Scene Navigation
section and trim, then hash UTF-8. Only that canonical body is injected. L2
navigation is separately rendered as evidence. Stored originals remain intact.

Generated titles, paths and bodies are JSON data with literal < and > escaped.
Static source/generation/verification notices and the trusted tools guide sit
outside that data. Service permissions remain enforced by trusted code.

Core exposes trustedL3Resolver({profileIsolation}) in src/core/hooks/auto-recall.ts.
It returns Promise<{content: string|null, injection: L3InjectionStatus}>.
RecallResult.l3Injection exposes the decision even when no body is injected.
TDAICore.handleBeforeRecall needs a separate application change to forward this
callback. Without it local/legacy L3 remains disabled and visibly unknown.

Refreshing injection does not erase previously delivered conversation history.
The next turn carries current state and omits withdrawn body; adapters never
reconstruct approval from transcript text.

Control API, owner-only review, revision handling and CLI examples are documented
in [memory-injection.md](../../../docs/agents/memory-injection.md).

Regression commands from repository root:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s agents/codex/mcp-hooks/tests -p 'test_*.py'
cd MemoryCore
./node_modules/.bin/vitest run src/core/hooks/injection-boundary.test.ts
node --import ./node_modules/tsx/dist/loader.mjs --test openclaw-plugin/tests/injection.test.ts
./node_modules/.bin/tsc -p openclaw-plugin/tsconfig.json --noEmit
```

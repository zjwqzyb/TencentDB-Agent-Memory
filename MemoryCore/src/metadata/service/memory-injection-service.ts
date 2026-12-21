import { z } from "zod";
import type { IMetadataStore } from "../store/interface.js";
import type { V3AuthContext } from "../router/auth.js";
import { MetadataError, type MetadataService } from "./metadata-service.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";
import { stripSceneNavigation } from "../../core/scene/scene-navigation.js";
import {
  assetMetadata, decideL3Injection, l3ContentHash, readInjectionPolicy, MEMORY_INJECTION_KEY,
  unavailableInjectionDecision, type InjectionPolicy, type InjectionPolicyEntry,
} from "../../core/profile/injection-policy.js";

export const memoryInjectionGetSchema = z.object({ team_id: z.string().min(1), agent_id: z.string().min(1) });
export const memoryInjectionUpdateSchema = memoryInjectionGetSchema.extend({
  expected_revision: z.number().int().nonnegative(),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  state: z.enum(["allowed", "quarantined", "withdrawn"]),
  reason: z.string().trim().min(1).max(2000),
  evidence_refs: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
}).refine((v) => v.state !== "allowed" || (v.content_sha256 !== null && v.evidence_refs.length > 0), {
  message: "Allow requires an exact content hash and explicit review evidence references",
});
export type ProfileReader = (teamId: string, agentId: string) => Promise<string | null>;

/** Only asset owners can change this namespace; model file tools cannot write it. */
export class MemoryInjectionService {
  constructor(private store: IMetadataStore, private metadata: MetadataService) {}

  /** Trusted data-plane read, scoped by the gateway; never returns audit body snapshots. */
  async decideForScope(teamId: string, agentId: string, content: string | null) {
    const agent = await this.store.getAgentById(agentId);
    const asset = await this.store.getAssetById(buildChatMemoryAssetId(teamId, agentId));
    if (!asset || asset.team_id !== teamId || asset.asset_type !== "chat_memory") {
      return unavailableInjectionDecision(content);
    }
    const policy = readInjectionPolicy(asset.metadata_json);
    // `active` is persisted by the legacy chat-memory ensure path; newer assets use `approved`.
    if (!agent || agent.team_id !== teamId || agent.status !== "active" || !["active", "approved"].includes(asset.status)) {
      return { ...unavailableInjectionDecision(content), revision: policy?.revision ?? 0 };
    }
    return decideL3Injection(content, policy);
  }

  private async asset(teamId: string, agentId: string, ctx: V3AuthContext) {
    const agent = await this.metadata.getAgentById(agentId);
    if (!agent || agent.team_id !== teamId) throw new MetadataError("asset_not_found", "Memory not found");
    const asset = await this.metadata.getAssetForCaller(buildChatMemoryAssetId(teamId, agentId), ctx);
    if (!asset || asset.asset_type !== "chat_memory" || asset.team_id !== teamId) {
      throw new MetadataError("asset_not_found", "Memory not found");
    }
    return asset;
  }

  async get(input: z.infer<typeof memoryInjectionGetSchema>, ctx: V3AuthContext, read: ProfileReader) {
    const asset = await this.asset(input.team_id, input.agent_id, ctx);
    const content = await read(input.team_id, input.agent_id);
    try {
      const policy = readInjectionPolicy(asset.metadata_json);
      return { asset_id: asset.asset_id, injection: await this.decideForScope(input.team_id, input.agent_id, content),
        history: asset.owner_user_id === ctx.userId ? policy?.history ?? [] : [] };
    } catch {
      throw new MetadataError("invalid_injection_policy", "Review state is invalid; injection remains disabled");
    }
  }

  async update(input: z.infer<typeof memoryInjectionUpdateSchema>, ctx: V3AuthContext, read: ProfileReader) {
    // Enforce schema again at the service boundary (direct callers cannot bypass allow prerequisites).
    const parsed = memoryInjectionUpdateSchema.safeParse(input);
    if (!parsed.success) throw new MetadataError("invalid_injection_policy", "Invalid review decision");
    input = parsed.data;
    const asset = await this.asset(input.team_id, input.agent_id, ctx);
    if (!ctx.userId || asset.owner_user_id !== ctx.userId) {
      throw new MetadataError("permission_denied", "Only the memory asset owner can change injection review state");
    }
    let previous: InjectionPolicy | null;
    let metadata: Record<string, unknown>;
    try { metadata = assetMetadata(asset.metadata_json); previous = readInjectionPolicy(asset.metadata_json); }
    catch { throw new MetadataError("invalid_injection_policy", "Invalid stored review state; no history was overwritten"); }
    if ((previous?.revision ?? 0) !== input.expected_revision) {
      throw new MetadataError("injection_conflict", "Review state changed; reload before deciding again");
    }
    const content = await read(input.team_id, input.agent_id);
    const hash = content === null ? null : l3ContentHash(content);
    if (hash !== input.content_sha256 || (input.state === "allowed" && !stripSceneNavigation(content ?? "").trim())) {
      throw new MetadataError("injection_conflict", "L3 content changed or is absent; inspect the current content first");
    }
    const entry: InjectionPolicyEntry = {
      revision: input.expected_revision + 1, state: input.state, content_sha256: hash,
      reason: input.reason, evidence_refs: input.evidence_refs, actor_user_id: ctx.userId,
      updated_at: new Date().toISOString(), content_snapshot: content,
    };
    metadata[MEMORY_INJECTION_KEY] = { ...entry, history: [...(previous?.history ?? []), entry] };
    const encoded = JSON.stringify(metadata);
    // Validate the complete candidate before mutating; parser and writer share every invariant.
    try { readInjectionPolicy(encoded); }
    catch { throw new MetadataError("invalid_injection_policy", "Invalid review candidate; no history was written"); }
    if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) {
      throw new MetadataError("invalid_injection_policy", "Review history storage limit reached; no existing history was removed");
    }
    const updated = await this.store.compareAndSwapAssetMetadata(asset, encoded);
    if (!updated) throw new MetadataError("injection_conflict", "Memory metadata changed; reload before deciding again");
    // Decision is still tied to the exact hash, even if a generator changes the body during this write.
    return { asset_id: asset.asset_id, injection: await this.decideForScope(input.team_id, input.agent_id, content),
      history: readInjectionPolicy(updated.metadata_json)!.history };
  }
}

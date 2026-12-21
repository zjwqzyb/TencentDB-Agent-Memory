import { z } from "zod";
import type { V3AuthContext } from "../router/auth.js";
import { MetadataError, type MetadataService } from "./metadata-service.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";
import type { PublicationRepository, PublicationState } from "../../core/profile/publication.js";
import { contentHash, deriveProvenance } from "../../core/provenance/contract.js";
import { publicationBody, type PublicationDocuments } from "../../core/profile/publication-validation.js";
import { parseSceneBlock, formatSceneBlock } from "../../core/scene/scene-format.js";
import { formatPersonaDocument } from "../../core/persona/persona-format.js";

export const memoryPublicationGetSchema = z.object({ team_id: z.string().min(1), agent_id: z.string().min(1) }).strict();
export const memoryPublicationUpdateSchema = memoryPublicationGetSchema.extend({
  expected_revision: z.number().int().positive(), request_id: z.string().min(1).max(200),
  candidate_id: z.string().min(1).max(200),
  action: z.enum(["validate", "publish", "reject", "withdraw", "rollback", "revise"]),
  reason: z.string().trim().min(1).max(2000),
  evidence_refs: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
  confirm_high_risk: z.boolean().default(false),
  documents: z.record(z.string(), z.string().max(1_000_000).nullable()).optional(),
}).strict();
export type PublicationResolver = (teamId: string, agentId: string) => Promise<PublicationRepository>;

function view(state: PublicationState | null, canReview = true) {
  if (!state) return null;
  if (!canReview) {
    // Sharing approved memory never shares unpublished proposals, raw evidence,
    // rejected text, private review reasons or withdrawn release snapshots.
    const release = state.active_release_id ? state.releases[state.active_release_id] : undefined;
    return { schema_version: state.schema_version, revision: state.revision, head_revision: state.head_revision,
      active_release_id: state.active_release_id, history: [],
      releases: release ? [release] : [],
      candidates: release ? [{ id: release.candidate_id, state: "published", base_release_id: null,
        base_head_revision: state.head_revision, documents: release.documents, sources: [], history: [],
        validation: { automatic: false, requires_confirmation: false, issues: [], hard_failures: [], claims: [] } }] : [] };
  }
  // API clients cannot address the idempotency map, and the UI uses lists.
  const { requests: _requests, candidates, releases, ...rest } = state;
  return { ...rest, candidates: Object.values(candidates), releases: Object.values(releases) };
}

export class MemoryPublicationService {
  constructor(private readonly metadata: MetadataService, private readonly resolve: PublicationResolver) {}

  private async access(teamId: string, agentId: string, ctx: V3AuthContext) {
    const agent = await this.metadata.getAgentById(agentId);
    const asset = await this.metadata.getAssetForCaller(buildChatMemoryAssetId(teamId, agentId), ctx);
    if (!agent || agent.team_id !== teamId || !asset || asset.team_id !== teamId || asset.asset_type !== "chat_memory") {
      throw new MetadataError("asset_not_found", "Memory not found");
    }
    const member = ctx.userId ? await this.metadata.getTeamMember(teamId, ctx.userId) : null;
    const canReview = !!ctx.userId && asset.owner_user_id === ctx.userId && member?.status === "active"
      && agent.status === "active" && ["active", "approved"].includes(asset.status);
    return { asset, canReview };
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof MetadataError) throw error;
      const message = error instanceof Error ? error.message : "";
      if (/^PUBLICATION_(REVISION_CONFLICT|BASE_RELEASE_CONFLICT|REQUEST_CONTENT_MISMATCH)$/.test(message)) {
        throw new MetadataError("publication_conflict", "Publication changed; reload the candidate and review again");
      }
      if (/UNSUPPORTED|UNAVAILABLE|CORRUPT|INVALID_STATE|INVALID_HEAD/.test(message)) {
        throw new MetadataError("publication_unavailable", "Publication storage is unavailable; current published content was retained");
      }
      if (/^PUBLICATION_/.test(message)) throw new MetadataError("invalid_publication", message);
      throw error;
    }
  }

  async get(input: z.infer<typeof memoryPublicationGetSchema>, ctx: V3AuthContext) {
    const { asset, canReview } = await this.access(input.team_id, input.agent_id, ctx);
    return this.run(async () => ({ asset_id: asset.asset_id, can_review: canReview,
      state: view(await (await this.resolve(input.team_id, input.agent_id)).read(), canReview) }));
  }

  async update(raw: z.infer<typeof memoryPublicationUpdateSchema>, ctx: V3AuthContext) {
    const parsed = memoryPublicationUpdateSchema.safeParse(raw);
    if (!parsed.success) throw new MetadataError("invalid_publication", "Invalid publication decision");
    const input = parsed.data;
    const { asset, canReview } = await this.access(input.team_id, input.agent_id, ctx);
    if (!canReview) throw new MetadataError("permission_denied", "Only an active memory owner can review and publish candidates");
    return this.run(async () => {
      const repository = await this.resolve(input.team_id, input.agent_id);
      if (input.action === "revise") {
        const state = await repository.read();
        if (!state) throw new Error("PUBLICATION_REVISION_CONFLICT");
        const candidate = state.candidates[input.candidate_id];
        const replay = state.requests[input.request_id];
        if (!candidate || (!replay && !["candidate", "validated", "rejected"].includes(candidate.state))) throw new Error("PUBLICATION_INVALID_TRANSITION");
        if (!input.documents || !Object.keys(input.documents).length) throw new Error("PUBLICATION_EMPTY_PATCH");
        const documents: PublicationDocuments = {};
        for (const [key, content] of Object.entries(input.documents)) {
          if (content === null) { documents[key] = null; continue; }
          const body = publicationBody(key, content);
          const provenance = deriveProvenance({ content: body, inputs: candidate.sources.map(source => source.provenance),
            generation: { ...candidate.generation, generation_id: `revision:${contentHash(input.request_id)}` } });
          documents[key] = { provenance, content: key === "persona.md" ? formatPersonaDocument(body, { provenance })
            : formatSceneBlock({ ...parseSceneBlock(content, key).meta, metadata: { provenance } }, body) };
        }
        // Revisions are new immutable candidates. Original automatic checks,
        // previous decisions and their reasons remain attached to the old one.
        await repository.stage({ request_id: input.request_id, expected_revision: input.expected_revision,
          base_release_id: replay ? state.candidates[replay.candidate_id].base_release_id : state.active_release_id,
          parent_candidate_id: candidate.id, actor_user_id: ctx.userId!, documents, sources: candidate.sources,
          generation: candidate.generation, reason: input.reason });
      } else {
        await repository.transition({ request_id: input.request_id, expected_revision: input.expected_revision,
          candidate_id: input.candidate_id, action: input.action, actor_user_id: ctx.userId!,
          reason: input.reason, evidence_refs: input.evidence_refs, confirm_high_risk: input.confirm_high_risk });
      }
      return { asset_id: asset.asset_id, can_review: true, state: view(await repository.read()) };
    });
  }
}

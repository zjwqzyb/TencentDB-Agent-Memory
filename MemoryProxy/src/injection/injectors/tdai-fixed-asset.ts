/**
 * Shared helper for chat_memory injectors:
 * resolves (team, user, agent, name) ctx for self + imported ≤2 agents,
 * cached in ctx.metadata.custom for reuse across injectors.
 *
 * Now uses MetadataClient (kernel /v3/meta/agent-fixed-asset/list-with-detail)
 * instead of TMC's proxy endpoint.
 */

import type { AgentContext } from "../types.js";
import type { TdaiIdentity } from "../../tdai/types.js";
import type { MetadataClient } from "../../meta/client.js";
import type { TdaiClient } from "../../tdai/client.js";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface FixedAssetCtx {
  teamId: string;
  userId: string;
  agentId: string;
  agentName: string;
  isSelf: boolean;
}

const CACHE_KEY = "__tdaiFixedAssetCtxs";

/**
 * Automatic injection requires a fresh binding AND ACL decision each request.
 * Kept separate from the manual-read resolver below: errors never imply self access.
 */
export async function resolveInjectionAssetCtxs(
  identity: TdaiIdentity,
  metadataClient: MetadataClient | null,
  dataClient: TdaiClient,
): Promise<FixedAssetCtx[]> {
  if (!metadataClient || !identity.userKey) return [];
  try {
    const detail = await metadataClient.getAgentFixedAssets(identity.agentId, {
      applyVisibilityFilter: true, assetTypes: ["chat_memory"],
    });
    const self = detail.agent;
    if (self.agent_id !== identity.agentId || self.team_id !== identity.teamId
      || typeof self.owner_user_id !== "string" || !self.owner_user_id
      || (self.status !== undefined && self.status !== "active")) return [];
    const candidates: FixedAssetCtx[] = [{
      teamId: identity.teamId, userId: self.owner_user_id,
      agentId: identity.agentId, agentName: String(self.name || identity.agentId), isSelf: true,
    }];
    const seen = new Set([identity.agentId]);
    for (const item of detail.items) {
      if (item.asset_type !== "chat_memory") continue;
      const parsed = parseChatMemoryAssetId(item.asset_id);
      if (!parsed || seen.has(parsed.agentId)) continue;
      seen.add(parsed.agentId);
      try {
        const source = await metadataClient.getAgent(parsed.agentId);
        if (source.agent_id !== parsed.agentId || source.team_id !== parsed.teamId
          || !source.owner_user_id || (source.status !== undefined && source.status !== "active")) continue;
        // Do not impose a destination-team whitelist: cross-team visibility is a server ACL decision.
        candidates.push({ teamId: source.team_id, userId: source.owner_user_id,
          agentId: source.agent_id, agentName: source.name || source.agent_id, isSelf: false });
      } catch { /* An unavailable/deleted/invisible source is not injectable. */ }
    }
    const authorized: FixedAssetCtx[] = [];
    for (const candidate of candidates) {
      try {
        const acl = await dataClient.checkAcl({
          user_key: identity.userKey,
          asset_id: `chat_memory-${candidate.teamId}-${candidate.agentId}`,
          action: "read", agent_id: identity.agentId,
        });
        if (acl.allowed === true && (candidate.isSelf || authorized.filter((c) => !c.isSelf).length < 2)) {
          authorized.push(candidate);
        }
      } catch { /* Fail closed; never reuse a prior request's ACL decision. */ }
    }
    return authorized;
  } catch {
    return [];
  }
}

function parseChatMemoryAssetId(assetId: string): { teamId: string; agentId: string } | null {
  if (!assetId.startsWith("chat_memory-")) return null;
  const marker = "-agt";
  const idx = assetId.lastIndexOf(marker);
  if (idx < 0) return null;
  const inner = assetId.slice("chat_memory-".length);
  const dashAgt = inner.lastIndexOf(marker);
  if (dashAgt < 0) return null;
  return {
    teamId: inner.slice(0, dashAgt),
    agentId: inner.slice(dashAgt + 1),
  };
}

// ── Resolver ───────────────────────────────────────────────────────────────────

/**
 * Get [self, ...imported] ctx. Within a single request, repeat calls hit the
 * ctx cache and do NOT re-call the kernel.
 *
 * Fails gracefully: if kernel is unreachable or the agent has no fixed assets,
 * returns a single entry representing `identity` itself.
 */
export async function resolveFixedAssetCtxs(
  ctx: AgentContext,
  identity: TdaiIdentity,
  client: MetadataClient | null,
): Promise<FixedAssetCtx[]> {
  const custom = (ctx.metadata.custom ?? {}) as Record<string, unknown>;
  const cached = custom[CACHE_KEY] as FixedAssetCtx[] | undefined;
  if (Array.isArray(cached) && cached.length > 0) return cached;

  const selfCtx: FixedAssetCtx = {
    teamId: identity.teamId,
    userId: identity.userId,
    agentId: identity.agentId,
    agentName: identity.agentId,
    isSelf: true,
  };

  if (!client) {
    const list = [selfCtx];
    custom[CACHE_KEY] = list;
    ctx.metadata.custom = custom;
    return list;
  }

  let result: FixedAssetCtx[] = [selfCtx];
  try {
    // 只关心 chat_memory 绑定（下方循环 `item.asset_type !== "chat_memory"` 一律跳过），
    // 让 core 在 SQL 层过滤：无关类型（skill / wiki / code_graph）不再占分页额度，
    // 避免 skill 特别多的 agent（实际线上 519 skill）把 chat_memory 挤出翻页硬上限。
    const detail = await client.getAgentFixedAssets(identity.agentId, { assetTypes: ["chat_memory"] });
    const selfAgent = detail.agent as { agent_id?: string; team_id?: string; owner_user_id?: string };
    const selfTeamId = selfAgent?.team_id || identity.teamId;

    const items: FixedAssetCtx[] = [];
    for (const item of detail.items) {
      if (item.asset_type !== "chat_memory") continue;
      const parsed = parseChatMemoryAssetId(item.asset_id);
      if (!parsed) continue;
      if (parsed.teamId !== selfTeamId) continue;
      if (parsed.agentId === (selfAgent?.agent_id ?? identity.agentId)) continue;

      try {
        const sourceAgent = await client.getAgent(parsed.agentId);
        if (sourceAgent.team_id !== selfTeamId) continue;
        items.push({
          teamId: sourceAgent.team_id,
          userId: sourceAgent.owner_user_id ?? identity.userId,
          agentId: sourceAgent.agent_id,
          agentName: sourceAgent.name || item.name || sourceAgent.agent_id,
          isSelf: false,
        });
      } catch {
        // 绑定的来源 agent 已删除/不可见时跳过，避免用 chat_memory asset_id 当 agent_id 查询导致空召回。
      }
    }

    if (items.length > 0) {
      // Prepend self (skip the temporary selfCtx)
      result = [
        {
          teamId: selfTeamId,
          userId: selfAgent?.owner_user_id ?? identity.userId,
          agentId: selfAgent?.agent_id ?? identity.agentId,
          agentName: (selfAgent as any)?.name ?? identity.agentId,
          isSelf: true,
        },
        ...items.slice(0, 2), // max 2 imported
      ];
    }
  } catch (err) {
    // Silently degrade: inject only self
    console.warn("[fixed-asset] kernel error, injecting only self:", (err as Error).message);
  }

  custom[CACHE_KEY] = result;
  ctx.metadata.custom = custom;
  return result;
}

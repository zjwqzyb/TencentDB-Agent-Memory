import type { AgentContext, ContextBlock, InjectionHook, HookPriority } from "../types.js";
import { HOOK_PRIORITY } from "../types.js";
import { getLastUserMessage, getMessageText } from "../context.js";
import type { TdaiClient } from "../../tdai/client.js";
import { getTdaiIdentity } from "../../tdai/identity.js";
import { extractUserQueryText } from "../../tdai/recorder.js";
import type { CoreSkillConfig } from "../../types.js";
import { getMetadataClient } from "../../meta/client.js";
import { resolveFixedAssetCtxs } from "./tdai-fixed-asset.js";
import { HISTORY_BOUNDARY, historyJson } from "../history.js";
import type { TdaiL1Memory } from "../../tdai/types.js";

type InjectionL1Memory = TdaiL1Memory & {
  publication_status?: string;
  publication_state?: string;
  expires_at?: string | number | null;
  valid_until?: string | number | null;
  version?: number;
  source_refs?: unknown[];
  provenance?: { source_refs?: unknown[]; scope?: Record<string, unknown> };
  scope?: Record<string, unknown>;
};

function statusOf(item: InjectionL1Memory): string | undefined {
  const value = item.publication_status ?? item.publication_state;
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

function expiryOf(item: InjectionL1Memory): number | undefined {
  for (const value of [item.expires_at, item.valid_until]) {
    if (value === null || value === undefined || value === "") continue;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function refsOf(item: InjectionL1Memory): unknown[] {
  return Array.isArray(item.source_refs) ? item.source_refs
    : Array.isArray(item.provenance?.source_refs) ? item.provenance.source_refs : [];
}

function sourceKey(item: InjectionL1Memory): string {
  return refsOf(item).map((ref) => {
    if (typeof ref === "string") return ref;
    if (!ref || typeof ref !== "object") return "";
    const r = ref as Record<string, unknown>;
    return `${String(r.layer ?? "")}:${String(r.id ?? "")}`;
  }).filter(Boolean).sort().join("|");
}

function inScope(item: InjectionL1Memory, ctx: { teamId: string; agentId: string }): boolean {
  const scopes = [item.scope, item.provenance?.scope].filter(Boolean) as Array<Record<string, unknown>>;
  for (const scope of scopes) {
    if (typeof scope.team_id === "string" && scope.team_id && scope.team_id !== ctx.teamId) return false;
    if (typeof scope.agent_id === "string" && scope.agent_id && scope.agent_id !== ctx.agentId) return false;
  }
  return true;
}

function filterInjectionHits(items: TdaiL1Memory[], ctx: { teamId: string; agentId: string }): InjectionL1Memory[] {
  const now = Date.now();
  const eligible = items.map((item) => item as InjectionL1Memory).filter((item) => {
    const status = statusOf(item);
    if (status && !["published", "active", "current"].includes(status)) return false;
    const expires = expiryOf(item);
    return (expires === undefined || expires > now) && inScope(item, ctx);
  });
  const deduped = new Map<string, InjectionL1Memory>();
  for (const item of eligible) {
    const key = sourceKey(item) || `record:${item.id}`;
    const prior = deduped.get(key);
    if (!prior) { deduped.set(key, item); continue; }
    const version = item.version ?? 0;
    if (version > (prior.version ?? 0) || (version === (prior.version ?? 0)
      && Date.parse(item.updatedAt ?? "") > Date.parse(prior.updatedAt ?? ""))) deduped.set(key, item);
  }
  return [...deduped.values()].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity)
    || Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? "")
    || (b.version ?? 0) - (a.version ?? 0));
}

/**
 * L1 召回（"自有 + 借入"跨 agent 合并 top-K）：
 *   1. 从 ctx 拿当前 (team, user, agent) identity（ProxyConfig 走出来的）
 *   2. 调控制面 /fixed-asset-agents 拿 [self, ...借入≤2]
 *   3. 对每个 ctx 并发 /atomic/search (query=last user message)
 *   4. 合并所有命中 → 按 score 降序 → 取前 globalTopK
 *   5. 注入到 user.before，每条标 [from <agent_name>]
 *
 * 控制面不可达时降级：仅查当前 agent 的 L1（与改造前的行为一致）。
 */
export class TdaiL1RecallInjector implements InjectionHook {
  id = "tdai-l1-recall-injector";
  point = "user.before" as const;
  priority: HookPriority = HOOK_PRIORITY.MEMORY;
  description = "Recall TDAI L1 memories from self + imported agents and prepend them to the current user turn";

  /**
   * @param sessionInitConfig 用来调控制面拿 fixed-asset-agents；如果 null，
   *        injector 退化到"只查当前 agent"模式，保持向后兼容。
   * @param perAgentLimit 每个 agent 各自从 tdai 召回多少条（默认 = client 配置）
   * @param globalTopK 合并后保留多少条（默认 5）
   */
  constructor(
    private client: TdaiClient,
    private coreSkillCfg: Pick<CoreSkillConfig, "endpoint" | "serviceToken" | "serviceId" | "timeoutMs"> | null = null,
    private perAgentLimit: number | undefined = undefined,
    private globalTopK = 5,
    /**
     * ACL 校验客户端，通常与 `client` 是同一个 TdaiClient 实例。传入后每个
     * fixed-asset ctx 都会走 acl/check(read) 过滤。为 null 时保留旧行为。
     */
    private aclClient: TdaiClient | null = null,
  ) {}

  async execute(ctx: AgentContext): Promise<ContextBlock[]> {
    const identity = getTdaiIdentity(ctx.metadata.custom);
    if (!identity) return [];

    const lastUser = getLastUserMessage(ctx);
    if (!lastUser) return [];
    // 用「干净的真实 user_query」作检索词，而不是整条原始消息 blob
    // （后者含 <user_info>/<additional_data>/<question_answer> 等噪声，
    //  会让 FTS5/向量检索命中率极低甚至 0，导致 L1 召不回）。
    const query = extractUserQueryText(getMessageText(lastUser)).trim().slice(0, 2048);
    if (!query) return [];

    // 拿 self + 借入 ≤2 个的 ctx 列表
    const session = (ctx.metadata.custom as any)?.session as { user_key?: string; space_id?: string } | undefined;
    const userKey = session?.user_key;
    // spaceId 来自 session 注册时保存的 URL path 中的 `/proxy/<spaceId>/...`；
    // 用作内核的 `x-tdai-service-id` 头做租户路由。
    const spaceId = session?.space_id ?? "";
    const mc = this.coreSkillCfg && userKey
      ? getMetadataClient(this.coreSkillCfg, spaceId, userKey)
      : null;
    const ctxs = await resolveFixedAssetCtxs(ctx, identity, mc);

    // 并发对每个 ctx search L1
    const groups = await Promise.all(
      ctxs.map(async (c) => {
        try {
          const items = await this.client.searchL1ForCtx(
            { teamId: c.teamId, userId: c.userId, agentId: c.agentId, agentName: c.agentName },
            query,
            identity.sessionId,
            identity.taskId,
            this.perAgentLimit,
          );
          return filterInjectionHits(items, c).map((m) => ({
          ...m,
          fromAgentId: c.agentId,
          fromAgentName: c.agentName,
          }));
        } catch (error) {
          // A denied/unreachable imported source must not fail open or block
          // self recall; the bounded result is simply an empty group.
          console.warn(`[tdai-l1-recall] source unavailable (${c.agentId}):`, error instanceof Error ? error.message : String(error));
          return [];
        }
      }),
    );
    // 合并所有命中，按 score 降序（缺 score 的排末尾）
    const merged = ([] as Array<(typeof groups)[number][number]>)
      .concat(...groups)
      .sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))
      .slice(0, this.globalTopK);

    if (merged.length === 0) return [];

    const lines: string[] = [
      "<tdai_recalled_l1_memories>",
      HISTORY_BOUNDARY,
      historyJson(merged.map((m) => ({ source: "TDAI", layer: "L1", generated: true,
        id: m.id, type: m.type ?? "memory", source_agent_id: m.fromAgentId,
        source_agent_name: m.fromAgentName ?? null, updated_at: m.updatedAt ?? null,
        score: m.score ?? null, content: m.content }))),
    ];
    lines.push("</tdai_recalled_l1_memories>");

    return [
      {
        type: "text",
        content: lines.join("\n"),
        metadata: {
          source: this.id,
          count: merged.length,
          sources: ctxs.map((c) => c.agentId),
        },
      },
    ];
  }
}

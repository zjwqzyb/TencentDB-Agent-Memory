import { createHash } from "node:crypto";
import { z } from "zod";
import { stripSceneNavigation } from "../scene/scene-navigation.js";

/** Transitional injection control, independent from future publication state. */
export const MEMORY_INJECTION_KEY = "memory_injection";
export type InjectionPolicyState = "allowed" | "quarantined" | "withdrawn";
export interface InjectionPolicyEntry {
  revision: number;
  state: InjectionPolicyState;
  content_sha256: string | null;
  reason: string;
  evidence_refs: string[];
  actor_user_id: string;
  updated_at: string;
  /** Original body retained for review; never exposed by the automatic injection read. */
  content_snapshot: string | null;
}
export interface InjectionPolicy extends InjectionPolicyEntry {
  history: InjectionPolicyEntry[];
}
export interface InjectionDecision {
  state: InjectionPolicyState | "legacy_unknown" | "unreviewed" | "unavailable";
  allowed: boolean;
  revision: number;
  content_sha256: string | null;
  reason: string;
}
export function l3ContentHash(content: string): string {
  return createHash("sha256").update(stripSceneNavigation(content).trim()).digest("hex");
}
export function assetMetadata(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid asset metadata");
  return value as Record<string, unknown>;
}
/** Public asset inventories must never carry private review-body snapshots. */
export function redactInjectionMetadata<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactInjectionMetadata) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key === "metadata_json" && typeof item === "string") {
      try {
        const metadata = assetMetadata(item);
        if (MEMORY_INJECTION_KEY in metadata) {
          delete metadata[MEMORY_INJECTION_KEY];
          return [key, JSON.stringify(metadata)];
        }
      } catch {
        // Corrupt metadata must not become a way to bypass snapshot redaction.
        return [key, "{}"];
      }
    }
    return [key, redactInjectionMetadata(item)];
  })) as T;
}
const entrySchema = z.object({
  revision: z.number().int().positive(),
  state: z.enum(["allowed", "quarantined", "withdrawn"]),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  reason: z.string().trim().min(1).max(2000),
  evidence_refs: z.array(z.string().trim().min(1).max(1000)).max(30),
  actor_user_id: z.string().min(1),
  updated_at: z.string().datetime(),
  content_snapshot: z.string().nullable(),
}).strict().refine((entry) => {
  const snapshotHash = entry.content_snapshot === null ? null : l3ContentHash(entry.content_snapshot);
  return snapshotHash === entry.content_sha256 && (entry.state !== "allowed"
    || (entry.content_snapshot !== null && !!stripSceneNavigation(entry.content_snapshot).trim() && entry.evidence_refs.length > 0));
});
const policySchema = entrySchema.safeExtend({ history: z.array(entrySchema).min(1) });
export function readInjectionPolicy(raw: string): InjectionPolicy | null {
  const value = assetMetadata(raw)[MEMORY_INJECTION_KEY];
  if (value === undefined) return null;
  const parsed = policySchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid injection policy");
  const { history, ...current } = parsed.data;
  if (history.length !== current.revision || history.some((entry, i) => entry.revision !== i + 1)
    || JSON.stringify(current) !== JSON.stringify(history.at(-1))) {
    throw new Error("Invalid injection policy");
  }
  return parsed.data;
}
export function decideL3Injection(content: string | null, policy: InjectionPolicy | null): InjectionDecision {
  const hash = content === null ? null : l3ContentHash(content);
  const base = { revision: policy?.revision ?? 0, content_sha256: hash };
  if (!policy) return { ...base, state: "legacy_unknown", allowed: false, reason: "No explicit review for this L3 version" };
  if (policy.state !== "allowed") return { ...base, state: policy.state, allowed: false, reason: policy.reason };
  if (!content || !stripSceneNavigation(content).trim() || policy.content_sha256 !== hash) {
    return { ...base, state: "unreviewed", allowed: false, reason: "L3 content changed or is absent; review required" };
  }
  return { ...base, state: "allowed", allowed: true, reason: policy.reason };
}
export function unavailableInjectionDecision(content: string | null = null): InjectionDecision {
  return { state: "unavailable", allowed: false, revision: 0,
    content_sha256: content === null ? null : l3ContentHash(content), reason: "Injection review state unavailable" };
}

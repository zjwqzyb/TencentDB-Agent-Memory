import { legacyProvenance, normalizeMemoryMetadata } from "../provenance/contract.js";

/** Symbols cannot be supplied through public JSON or LLM tool parameters. */
export const runtimeSkillMetadata = Symbol("runtimeSkillMetadata");

export function publicSkillMetadata(value: unknown): Record<string, unknown> {
  const metadata = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const { provenance: _discarded, ...custom } = metadata;
  return custom;
}

export function skillWriteMetadata(input: {
  metadata?: Record<string, unknown>;
  [runtimeSkillMetadata]?: Record<string, unknown>;
}, content: string, previous?: string): Record<string, unknown> {
  if (input[runtimeSkillMetadata]) return normalizeMemoryMetadata(input[runtimeSkillMetadata], content);
  const old = previous ? normalizeMemoryMetadata(previous, content) : {};
  return {
    ...old, ...publicSkillMetadata(input.metadata),
    provenance: previous ? old.provenance : legacyProvenance("public_metadata_not_evidence"),
  };
}

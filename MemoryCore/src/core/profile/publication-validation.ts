import { readProvenance, contentHash, type EvidenceEnvelope } from "../provenance/contract.js";
import { parseSceneBlock } from "../scene/scene-format.js";
import { parsePersonaDocument } from "../persona/persona-format.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import type { ProfileIsolation } from "./profile-scope.js";

export interface PublicationSource { id: string; content: string; provenance: EvidenceEnvelope }
export interface PublicationDocument { content: string; provenance: EvidenceEnvelope }
export type PublicationDocuments = Record<string, PublicationDocument | null>;
export interface PublicationClaimCheck {
  key: string; line: number; text: string; source_ids: string[];
  literals: string[]; issues: string[];
}
export interface PublicationValidation {
  automatic: boolean; requires_confirmation: boolean; issues: string[]; hard_failures: string[];
  claims: PublicationClaimCheck[];
}

export function publicationBody(key: string, content: string): string {
  return key === "persona.md" ? parsePersonaDocument(stripSceneNavigation(content)).content.trim()
    : parseSceneBlock(content, key).content.trim();
}

// These checks are intentionally conservative. Passing the literal checks is
// not a semantic verdict. Only a complete unchanged source statement can take
// the automatic path; paraphrases need a separately recorded human decision.
const riskPattern = /(?:必须|一律|永久|所有团队|团队规范|团队规则|授权|权限|审批|执行|运行命令|自动重试|不得|禁止|SOP|doctrine|\bmust\b|\bshall\b|\balways\b|\bnever\b|\bpermission\b|\bauthoriz|\bexecute\b|\brun\s|\bpolicy\b|\brules?\b)/i;
const literalPattern = /`[^`\n]+`|(?:https?:\/\/[^\s<>]+)|(?:\/[A-Za-z0-9_{}.-]+){2,}(?:[?][^\s]+)?|\bmem:[\w-]+\b|\b(?:curl|sudo|rm|git|npm|pnpm|python3?|node)\s+[^\n;。]+|\b(?:v\d+(?:\.\d+)*[\w.-]*|\d+(?:\.\d+)+(?:-[\w.-]+)?)\b|\b\d+(?:\.\d+)?(?:%|ms|MB|GB|秒|天|次)?/g;
const commandPattern = /(?:`[^`]+`|\b(?:curl|sudo|rm|git|npm|pnpm|python3?|node|mem:[\w-]+)\b)/i;
function literals(text: string): string[] { return [...new Set(text.match(literalPattern) ?? [])]; }
function scopeMismatch(evidence: EvidenceEnvelope, isolation?: ProfileIsolation): boolean {
  return [evidence.scope, ...evidence.source_refs.map((ref) => ref.scope)].some((scope) =>
    !!((isolation?.teamId && scope.team_id && scope.team_id !== isolation.teamId)
      || (isolation?.agentId && scope.agent_id && scope.agent_id !== isolation.agentId)
      || (!isolation?.teamId && isolation?.userId && scope.user_id && scope.user_id !== isolation.userId)));
}

export function validatePublicationDocuments(
  documents: PublicationDocuments, sources: PublicationSource[], isolation?: ProfileIsolation,
): PublicationValidation {
  const issues = new Set<string>(); const hard = new Set<string>(); const claims: PublicationClaimCheck[] = [];
  let highRisk = false;
  if (!sources.length) issues.add("source_missing");
  const ids = new Set<string>();
  const inputs = sources.map((source) => {
    if (!source.id || ids.has(source.id)) hard.add("source_identity_invalid");
    ids.add(source.id);
    const body = publicationBody(source.id === "persona.md" ? source.id : "scene_blocks/source.md", source.content);
    const provenance = readProvenance({ provenance: source.provenance }, body);
    if (scopeMismatch(provenance, isolation)) hard.add("source_scope_mismatch");
    if ((isolation?.teamId && (!provenance.scope.team_id || provenance.source_refs.some(ref => !ref.scope.team_id)))
      || (isolation?.agentId && (!provenance.scope.agent_id || provenance.source_refs.some(ref => !ref.scope.agent_id)))) issues.add("source_scope_unknown");
    if (provenance.status !== "source_linked") issues.add("source_not_verified");
    return { ...source, body, provenance };
  });
  for (const [key, document] of Object.entries(documents)) {
    if (document === null) { issues.add("deletion_requires_review"); highRisk = true; continue; }
    const body = publicationBody(key, document.content);
    const provenance = readProvenance({ provenance: document.provenance }, body);
    if (scopeMismatch(provenance, isolation)) hard.add("source_scope_mismatch");
    if (provenance.status !== "source_linked") issues.add("output_not_source_linked");
    const sourceRefs = new Set(inputs.flatMap((source) => source.provenance.source_refs.map(ref => JSON.stringify(ref))));
    const outputRefs = new Set(provenance.source_refs.map(ref => JSON.stringify(ref)));
    for (const ref of provenance.source_refs) {
      if (!sourceRefs.has(JSON.stringify(ref))) hard.add("output_lineage_outside_input");
    }
    if (!body) { issues.add("empty_result"); continue; }
    // Index summaries are externally visible claims too, and must be checked.
    const summary = key === "persona.md" ? "" : parseSceneBlock(document.content, key).meta.summary;
    const lines = [...body.split("\n").map((text, line) => ({ text, line: line + 1 })),
      ...(summary ? [{ text: summary, line: 0 }] : [])];
    for (const { text: raw, line } of lines) {
      const text = raw.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/, "").trim();
      if (!text || /^```|^[-=]{3,}$/.test(text)) continue;
      const claimIssues: string[] = [];
      const matches = inputs.filter((source) => (source.body === text || source.body === body)
        && source.provenance.source_refs.every(ref => outputRefs.has(JSON.stringify(ref)))
        && Object.entries(source.provenance.scope).every(([key, value]) => value === null
          || value === undefined || provenance.scope[key as keyof typeof provenance.scope] === value));
      const claimLiterals = literals(text);
      for (const literal of claimLiterals) {
        if (!inputs.some((source) => source.body.includes(literal))) {
          claimIssues.push(`literal_missing:${literal}`); hard.add("unsupported_literal");
        }
      }
      if (riskPattern.test(text) || commandPattern.test(text)) {
        highRisk = true; claimIssues.push("high_risk_requires_confirmation");
      }
      // No substring auto-match: dropping "only if", negation, scope or an
      // exception from a longer source cannot acquire an automatic verdict.
      if (!matches.length) claimIssues.push("semantic_review_required");
      if (matches.some((source) => source.provenance.claim_type !== "observed_fact")) {
        claimIssues.push("attribution_review_required");
      }
      for (const issue of claimIssues) issues.add(issue.startsWith("literal_missing:") ? "unsupported_literal" : issue);
      claims.push({ key, line, text, source_ids: matches.map((source) => source.id), literals: claimLiterals, issues: claimIssues });
    }
    // A declaration with no checkable prose is an empty result, never a new SOP.
    if (!claims.some((claim) => claim.key === key)) issues.add("empty_result");
  }
  return { automatic: !issues.size && !hard.size && claims.length > 0,
    requires_confirmation: highRisk, issues: [...issues].sort(), hard_failures: [...hard].sort(), claims };
}

export function publicationValidationHash(report: PublicationValidation): string {
  return contentHash(JSON.stringify(report));
}

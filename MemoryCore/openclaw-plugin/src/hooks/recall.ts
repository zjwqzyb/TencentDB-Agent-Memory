/**
 * Recall hook (v3): search memories from Gateway + format prompt injection.
 */

import type { MemoryClient } from "@tencentdb-agent-memory/memory-sdk-ts-v2";
import { formatRecallResult } from "../format.js";
import { deniedL3 } from "../history-context.js";

const TAG = "[memory-client-v3][recall]";

interface Logger {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

export interface RecallOptions {
  query: string;
  maxResults: number;
  includePersona: boolean;
  includeSceneNav: boolean;
}

export interface RecallResult {
  prependContext?: string;
  appendSystemContext?: string;
}

export async function performRecall(
  client: MemoryClient,
  opts: RecallOptions,
  logger?: Logger,
  readL3Injection?: () => Promise<unknown>,
): Promise<RecallResult> {
  const startMs = Date.now();

  // Per-turn L1 search + policy-controlled L3 read + L2 list. No raw/cached L3 fallback.
  const [searchResult, persona, scenarios] = await Promise.allSettled([
    client.searchAtomic({ query: opts.query, limit: opts.maxResults }),
    opts.includePersona && readL3Injection
      ? readL3Injection()
      : Promise.resolve(deniedL3(opts.includePersona ? "injection_reader_missing" : "persona_disabled", "legacy_unknown")),
    opts.includeSceneNav ? client.listScenarios({}) : Promise.resolve(null),
  ]);

  // Extract results (graceful on failures)
  const l1Items = searchResult.status === "fulfilled" ? (searchResult.value?.items ?? []) : [];
  const personaRead = persona.status === "fulfilled" ? persona.value : deniedL3("injection_read_failed");
  const sceneEntries = scenarios.status === "fulfilled" && scenarios.value ? (scenarios.value.entries ?? []) : [];

  const elapsedMs = Date.now() - startMs;
  logger?.info(
    `${TAG} Recall complete (${elapsedMs}ms): L1=${l1Items.length}, ` +
    `scenes=${sceneEntries.length}`,
  );

  return formatRecallResult(l1Items, personaRead, sceneEntries);
}

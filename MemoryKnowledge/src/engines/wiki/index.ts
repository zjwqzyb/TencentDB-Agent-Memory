export {
  createWikiSourceManager,
  runIngestIncremental,
  createThrottledProgressFn,
  PROGRESS_THROTTLE_MS,
  type WikiSourceManager,
  type SearchOptions,
  type IngestProgress,
  type ProgressFn,
  type IngestExecOptions,
} from "./manager.js";
export type {
  WikiPage,
  WikiSourceConfig,
  WikiSourceState,
  GraphNode,
  GraphEdge,
  CommunityInfo,
  SearchResult,
  SearchResponse,
  RelatedPage,
  ResultLink,
} from "./types.js";

export {
  WikiCandidateStore,
  publishWikiCandidate,
  publishWikiCandidateToProject,
  type WikiCandidate,
  type WikiCandidateInput,
  type WikiCandidateStatus,
} from "./ingest-v2/candidate-publication.js";

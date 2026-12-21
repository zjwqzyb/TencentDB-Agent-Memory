import { metaPost, type RequestOptions } from './base';

export type PublicationCandidateState =
  'candidate' | 'validated' | 'published' | 'rejected' | 'superseded' | 'withdrawn';
export type PublicationAction =
  'validate' | 'publish' | 'reject' | 'withdraw' | 'rollback' | 'revise';

export interface PublicationDocument {
  content: string;
  provenance: unknown;
}
export interface PublicationHistory {
  revision: number;
  action: string;
  candidate_id: string;
  actor_user_id?: string | null;
  at?: string;
  reason?: string;
  evidence_refs?: string[];
  release_id?: string | null;
}
export interface PublicationCandidate {
  id: string;
  state: PublicationCandidateState;
  base_release_id: string | null;
  base_head_revision?: number;
  documents: Record<string, PublicationDocument | null>;
  sources: Array<{ id: string; content: string; provenance: unknown }>;
  validation: {
    automatic: boolean;
    requires_confirmation: boolean;
    issues: string[];
    hard_failures: string[];
    claims: Array<{
      key: string;
      line: number;
      text: string;
      source_ids: string[];
      literals: string[];
      issues: string[];
    }>;
  };
  history?: PublicationHistory[];
}
export interface PublicationRelease {
  id: string;
  candidate_id?: string;
  documents: Record<string, PublicationDocument>;
  index: unknown;
}
export interface PublicationState {
  revision: number;
  head_revision?: number;
  active_release_id: string | null;
  candidates: PublicationCandidate[];
  releases: PublicationRelease[];
  history: PublicationHistory[];
}

type PublicationResponse = Omit<PublicationResult, 'state'> & {
  state:
    | (Omit<PublicationState, 'releases'> & {
        releases: Array<Omit<PublicationRelease, 'id'> & { id?: string; release_id?: string }>;
      })
    | null;
};

/** The service exposes release_id and null before the first candidate exists. */
function normalizeResult(response: PublicationResponse): PublicationResult {
  const state = response.state;
  return {
    can_review: response.can_review,
    state: state
      ? {
          ...state,
          releases: state.releases.map((release) => {
            const id = release.release_id ?? release.id;
            if (!id) throw new Error('发布版本缺少标识，请刷新后重试。');
            return { ...release, id };
          }),
        }
      : { revision: 0, active_release_id: null, candidates: [], releases: [], history: [] },
  };
}
export interface PublicationResult {
  state: PublicationState;
  can_review: boolean;
}
export interface PublicationScope {
  team_id: string;
  agent_id: string;
}
export interface PublicationUpdate extends PublicationScope {
  expected_revision: number;
  request_id: string;
  candidate_id: string;
  action: PublicationAction;
  reason: string;
  evidence_refs: string[];
  confirm_high_risk?: boolean;
  documents?: Record<string, string | null>;
}

export const memoryPublicationApi = {
  get: (scope: PublicationScope, options?: RequestOptions) =>
    metaPost<PublicationResponse>('memory-publication/get', { ...scope }, options).then(
      normalizeResult,
    ),
  update: (input: PublicationUpdate) =>
    metaPost<PublicationResponse>('memory-publication/update', { ...input }).then(normalizeResult),
};

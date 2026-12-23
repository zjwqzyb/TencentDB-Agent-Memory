import { createHmac } from 'node:crypto';
import type { TeambitionIssueOperation } from './contracts.js';

export type TeambitionChangeReconciliationState = 'verified' | 'unknown' | 'not_attempted';

export interface TeambitionChangePendingOperationView {
  request_id: string;
  operation: TeambitionIssueOperation;
  task_id: string | null;
  agent_id: string;
  user_id: string;
  state: 'pending' | 'indeterminate' | 'applied' | 'failed';
  updated_at: string;
  reconciliation: {
    state: TeambitionChangeReconciliationState;
    reason?: string;
  };
}

export interface TeambitionChangeClaimView {
  task_id: string;
  external_id: string;
  agent_id: string;
  user_id: string;
  state: 'claimed';
  claimed_at: string;
  updated_at: string;
}

export interface TeambitionChangeTaskView {
  task_id: string;
  external_id: string;
  project_id: string;
  legacy_task_ids: string[];
  links: Array<{
    user_id: string;
    agent_id: string;
    bound_at: string;
  }>;
  sessions: Array<{
    user_id: string;
    agent_id: string;
    session_id: string;
    bound_at: string;
    last_seen_at: string;
  }>;
  claims: TeambitionChangeClaimView[];
  other_team_active_claims: number;
  pending_operations: TeambitionChangePendingOperationView[];
}

export interface TeambitionChangeImpactPreview {
  project: {
    id: string;
    organization_id: string;
  };
  allowed_project_ids: string[];
  tasks: {
    total: number;
    items: TeambitionChangeTaskView[];
  };
  claims: {
    blocking: boolean;
    items: TeambitionChangeClaimView[];
    other_team_active_count: number;
  };
  pending_operations: {
    total: number;
    items: TeambitionChangePendingOperationView[];
  };
  reconciled_operations: {
    total: number;
    items: TeambitionChangePendingOperationView[];
  };
  confirmation: {
    id: string;
    project_id: string;
    required: boolean;
    allowed: boolean;
    reason_required: boolean;
    state_digest: string;
    claim_digest: string;
    pending_digest: string;
    issued_at: string;
  };
  untrusted_content: true;
}

export interface TeambitionChangePendingOperationRecord {
  request_id: string;
  operation: TeambitionIssueOperation;
  task_id: string | null;
  state: 'pending' | 'indeterminate';
}

export interface TeambitionChangeImpactConfirmationView {
  confirmation_id: string;
  request_id: string;
  instance_id: string;
  team_id: string;
  user_id: string;
  project_id: string;
  reason: string | null;
  state_digest: string;
  claim_digest: string;
  pending_digest: string;
  pending_operations: TeambitionChangePendingOperationRecord[];
  task_source_unchanged: true;
  confirmed_at: string;
}

export function changeConfirmationToken(input: {
  instanceId: string;
  teamId: string;
  projectId: string;
  stateDigest: string;
  claimDigest: string;
  pendingDigest: string;
  secret: string;
}): string {
  return createHmac('sha256', input.secret)
    .update(
      JSON.stringify([
        input.instanceId,
        input.teamId,
        input.projectId,
        input.stateDigest,
        input.claimDigest,
        input.pendingDigest,
      ]),
    )
    .digest('hex');
}

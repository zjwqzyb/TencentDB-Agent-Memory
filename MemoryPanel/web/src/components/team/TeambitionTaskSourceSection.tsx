import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Form, Input } from 'tea-component';
import { ArrowRightLeft, Check, ExternalLink, FileSearch, Link2, RefreshCw, RotateCcw, Unlink, X } from 'lucide-react';
import {
  teambitionActivationApi,
  teambitionAdminApi,
  type TeambitionActivationPreview,
  type TeambitionCandidate,
  type TeambitionCandidateFailureCode,
  type TeambitionIssueStage,
  type TeambitionManagementStatus,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import { getErrorMessage } from '@/lib/error-message';
import { ApiError } from '@/lib/api/base';
import TeambitionActivationDialog from './TeambitionActivationDialog';
import TeambitionChangeImpactDialog from './TeambitionChangeImpactDialog';
import TeambitionProjectChangeDialog from './TeambitionProjectChangeDialog';
import TeambitionManagementMigrationDialog from './TeambitionManagementMigrationDialog';
import TeambitionManagementRollbackDialog from './TeambitionManagementRollbackDialog';
import { teambitionManagementRollbackApi } from './teambition-management-rollback-api';
import type { TeambitionChangeTargetPreview } from './teambition-change-impact-api';
import TeambitionStatusDefaults from './TeambitionStatusDefaults';
import TeambitionStatusMapping from './TeambitionStatusMapping';
import { teambitionStatusNamesApi } from './teambition-status-mapping-api';
import type { TeambitionStatusNamesState } from './teambition-status-name';
import './teambition-task-source.css';

type PendingAction = 'status' | 'start' | 'confirm' | 'cancel' | 'preview' | 'activate' | null;
type CandidateCallback = {
  candidateId: string | null;
  outcome: 'validated' | 'failed' | 'rejected';
  reason: string | null;
};

const CHANGE_CANDIDATE_STORAGE = 'memhub.teambition.change-candidate.v1';

function rememberChangeCandidate(teamId: string, candidateId: string) {
  try {
    sessionStorage.setItem(CHANGE_CANDIDATE_STORAGE, JSON.stringify({ teamId, candidateId }));
  } catch { /* The candidate remains available through a manual reopen. */ }
}

function readChangeCandidate(): { teamId: string; candidateId: string } | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(CHANGE_CANDIDATE_STORAGE) ?? 'null');
    if (typeof value?.teamId === 'string' && typeof value?.candidateId === 'string') return value;
  } catch { /* Ignore malformed or unavailable browser storage. */ }
  return null;
}

function clearChangeCandidate() {
  try { sessionStorage.removeItem(CHANGE_CANDIDATE_STORAGE); } catch { /* Ignore storage cleanup failures. */ }
}

const FAILURE_CODES: TeambitionCandidateFailureCode[] = [
  'ACCOUNT_INVALID',
  'AUTHORIZATION_DENIED',
  'AUTHORIZATION_CHANGED',
  'ORGANIZATION_MISMATCH',
  'PROJECT_NOT_FOUND',
  'PROJECT_AMBIGUOUS',
  'PROJECT_MISMATCH',
  'PROJECT_UNAVAILABLE',
  'PROJECT_ACCESS_DENIED',
  'IDENTITY_UNAVAILABLE',
  'REQUEST_FAILED',
];

function failureCode(value: string | null): TeambitionCandidateFailureCode | null {
  const normalized = value?.toUpperCase() as TeambitionCandidateFailureCode | undefined;
  return normalized && FAILURE_CODES.includes(normalized) ? normalized : null;
}

const ACTIVATION_ERRORS: Record<string, [string, string]> = {
  TB_MANAGEMENT_FORBIDDEN: ['只有有效团队所有者或管理员可以激活。', 'Only an active team owner or administrator can activate.'],
  TB_CANDIDATE_FORBIDDEN: ['只能由配置人使用本人候选完成激活。', 'Only the configurator can activate their own candidate.'],
  TB_CANDIDATE_NOT_FOUND: ['候选不存在或已过期，请重新验证。', 'The candidate is missing or expired. Verify it again.'],
  TB_CANDIDATE_CHANGED: ['候选已变化，请重新预览后再确认。', 'The candidate changed. Refresh the preview before confirming.'],
  TB_CONFIGURATION_CHANGED: ['配置版本已变化，请重新预览后再确认。', 'The configuration revision changed. Refresh the preview before confirming.'],
  TB_DEPLOYMENT_MANAGED: ['该团队仍由部署配置管理，不能通过首次激活覆盖。', 'This team is managed by deployment configuration and cannot be overwritten by first activation.'],
  TB_NATIVE_CLAIMS_ACTIVE: ['仍有有效原生领取，请重新预览并完成或释放。', 'Active native claims remain. Refresh the preview and complete or release them.'],
  TB_CONFIGURATION_WRITE_FAILED: ['保存失败，原任务来源保持不变。', 'Saving failed. The original task source remains active.'],
  TB_CONFIGURATION_STORE_INVALID: ['配置存储不可用，原任务来源保持不变。', 'The configuration store is unavailable. The original task source remains active.'],
  TB_CONFIGURATION_UNAVAILABLE: ['当前配置无法确认，已阻止激活和原生回退。', 'The current configuration cannot be verified. Activation and native fallback are blocked.'],
};

function activationErrorText(error: unknown, zh: boolean): string {
  const code = error instanceof ApiError ? error.rawMessage?.trim() : '';
  const text = code ? ACTIVATION_ERRORS[code] : undefined;
  return text ? text[zh ? 0 : 1] : getErrorMessage(error);
}

export function consumeCandidateCallback(): CandidateCallback | null {
  const queryStart = window.location.hash.indexOf('?');
  if (queryStart < 0) return null;
  const params = new URLSearchParams(window.location.hash.slice(queryStart + 1));
  const sources = params.getAll('teambition');
  const outcomes = params.getAll('outcome');
  if (
    sources.length !== 1 ||
    sources[0] !== 'candidate' ||
    outcomes.length !== 1 ||
    !['validated', 'failed', 'rejected'].includes(outcomes[0])
  ) {
    return null;
  }
  const outcome = outcomes[0] as CandidateCallback['outcome'];
  const candidateIds = params.getAll('candidate_id');
  if (
    (outcome === 'rejected' && candidateIds.length > 1) ||
    (outcome !== 'rejected' && (candidateIds.length !== 1 || !candidateIds[0]))
  ) {
    return null;
  }
  const reasons = params.getAll('reason');
  const reason = reasons.length === 1 && /^[a-z_]+$/.test(reasons[0]) ? reasons[0] : null;
  params.delete('teambition');
  params.delete('candidate_id');
  params.delete('outcome');
  params.delete('reason');
  const query = params.toString();
  const url = new URL(window.location.href);
  url.hash = `${window.location.hash.slice(0, queryStart)}${query ? `?${query}` : ''}`;
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return { candidateId: candidateIds[0] ?? null, outcome, reason };
}

export default function TeambitionTaskSourceSection({ teamId }: { teamId: string }) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const [status, setStatus] = useState<TeambitionManagementStatus | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [project, setProject] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [callback, setCallback] = useState<CandidateCallback | null>(null);
  const [activation, setActivation] = useState<{
    candidate: TeambitionCandidate;
    preview: TeambitionActivationPreview;
  } | null>(null);
  const [activationError, setActivationError] = useState('');
  const [activationNotice, setActivationNotice] = useState('');
  const [changeImpactOpen, setChangeImpactOpen] = useState(false);
  const [changeTargetOpen, setChangeTargetOpen] = useState(false);
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollbackEligible, setRollbackEligible] = useState(false);
  const [changeScope, setChangeScope] = useState<{
    teamId: string;
    revision: number;
    target: TeambitionChangeTargetPreview;
    candidateId?: string;
    candidateVersion?: number;
  } | null>(null);
  const [disconnectScope, setDisconnectScope] = useState<{
    teamId: string;
    revision: number;
  } | null>(null);
  const [statusDefaultsRevision, setStatusDefaultsRevision] = useState(0);
  const [statusNamesResult, setStatusNamesResult] = useState<{
    scope: string;
    state: TeambitionStatusNamesState;
    names: Record<string, string>;
  }>({ scope: '', state: 'idle', names: {} });
  const [statusNamesAttempt, setStatusNamesAttempt] = useState({ scope: '', value: 0 });
  const [mappingGuideStage, setMappingGuideStage] = useState<TeambitionIssueStage | null>(null);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const statusNamesRequestSequence = useRef(0);
  const callbackConsumed = useRef(false);
  const namesProjectId = status?.configured ? status.default_project_id : null;
  const namesConnected = Boolean(status?.configured && status.connected);
  const statusNamesScope = `${teamId}:${namesProjectId ?? 'native'}:${namesConnected ? 'connected' : 'disconnected'}`;
  const statusNamesAttemptValue = statusNamesAttempt.scope === statusNamesScope
    ? statusNamesAttempt.value
    : 0;
  const currentStatusNames = statusNamesResult.scope === statusNamesScope
    ? statusNamesResult
    : {
        scope: statusNamesScope,
        state: (!namesProjectId
          ? 'idle'
          : namesConnected
            ? 'loading'
            : 'unauthorized') as TeambitionStatusNamesState,
        names: {},
      };
  const statusNames = currentStatusNames.names;
  const statusNamesState = currentStatusNames.state;

  const refreshStatusDefaults = useCallback(() => {
    setStatusDefaultsRevision((revision) => revision + 1);
  }, []);

  const retryStatusNames = useCallback(() => {
    setStatusNamesAttempt((current) => ({
      scope: statusNamesScope,
      value: (current.scope === statusNamesScope ? current.value : 0) + 1,
    }));
  }, [statusNamesScope]);

  const failureMessage = useCallback(
    (code: TeambitionCandidateFailureCode | null) =>
      code
        ? t(`team.taskSource.failure.${code}`)
        : t('team.taskSource.callbackChanged'),
    [t],
  );

  const loadStatus = useCallback(async () => {
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('status');
    setError('');
    setStatus(null);
    try {
      const result = await teambitionAdminApi.status(teamId, controller.signal);
      if (sequence === requestSequence.current && !controller.signal.aborted) setStatus(result);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setStatus(null);
        setError(getErrorMessage(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }, [teamId]);

  useEffect(() => {
    if (!callbackConsumed.current) {
      callbackConsumed.current = true;
      setCallback(consumeCandidateCallback());
    }
    void loadStatus();
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [loadStatus]);

  useEffect(() => {
    if (changeScope || !status?.configured || status.management_source !== 'page') return;
    const pendingChange = readChangeCandidate();
    if (
      pendingChange?.teamId === teamId &&
      status.candidate?.candidate_id === pendingChange.candidateId
    ) {
      setChangeTargetOpen(true);
    }
  }, [changeScope, status, teamId]);

  useEffect(() => {
    setRollbackEligible(false);
    setRollbackOpen(false);
    if (!status || status.management_source !== 'page' || !status.can_manage || !status.oauth_available) return;
    const controller = new AbortController();
    void teambitionManagementRollbackApi.preview(teamId, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) setRollbackEligible(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRollbackEligible(false);
      });
    return () => controller.abort();
  }, [status, teamId]);

  useEffect(() => {
    const sequence = ++statusNamesRequestSequence.current;
    if (statusNamesAttemptValue === 0) setMappingGuideStage(null);
    if (!namesProjectId) {
      setStatusNamesResult({ scope: statusNamesScope, state: 'idle', names: {} });
      return;
    }
    if (!namesConnected) {
      setStatusNamesResult({ scope: statusNamesScope, state: 'unauthorized', names: {} });
      return;
    }

    const controller = new AbortController();
    setStatusNamesResult({ scope: statusNamesScope, state: 'loading', names: {} });
    void teambitionStatusNamesApi.view(teamId, controller.signal)
      .then((result) => {
        if (
          sequence !== statusNamesRequestSequence.current ||
          controller.signal.aborted
        ) return;
        if (result.project_id !== namesProjectId) {
          throw new Error('Teambition status names belong to a different project');
        }
        const hasNames = Object.values(result.status_names).some((name) => name.trim());
        if (!hasNames && statusNamesAttemptValue === 0) {
          retryStatusNames();
          return;
        }
        setStatusNamesResult({
          scope: statusNamesScope,
          state: hasNames ? 'ready' : 'empty',
          names: result.status_names,
        });
      })
      .catch((requestError) => {
        if (sequence !== statusNamesRequestSequence.current || controller.signal.aborted) return;
        const code = requestError instanceof ApiError ? requestError.rawMessage?.trim() : '';
        if (code && ['TB_NOT_CONNECTED', 'TB_AUTH_REJECTED', 'TB_USER_MISMATCH', 'TB_PROJECT_NOT_AUTHORIZED'].includes(code)) {
          setStatusNamesResult({ scope: statusNamesScope, state: 'unauthorized', names: {} });
        } else if (statusNamesAttemptValue === 0) {
          retryStatusNames();
        } else {
          // Older Panel versions and terminal failures retain the status ID fallback.
          setStatusNamesResult({ scope: statusNamesScope, state: 'error', names: {} });
        }
      });
    return () => controller.abort();
  }, [
    namesConnected,
    namesProjectId,
    retryStatusNames,
    statusNamesAttemptValue,
    statusNamesScope,
    teamId,
  ]);

  function replaceCandidate(candidate: TeambitionCandidate) {
    setStatus((current) => (current ? { ...current, candidate } : current));
  }

  function configureStatusMapping(stage: TeambitionIssueStage) {
    if (!status?.can_manage) return;
    if (status.management_source === 'deployment') {
      setActivationNotice('');
      setMigrationOpen(true);
      return;
    }
    setMappingGuideStage(stage);
    window.requestAnimationFrame(() => {
      const mapping = document.getElementById('shared-status-mapping');
      mapping?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      mapping?.focus({ preventScroll: true });
    });
  }

  async function startCandidate() {
    if (pending || !project.trim()) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('start');
    setError('');
    setCallback(null);
    try {
      const result = await teambitionAdminApi.start(
        teamId,
        {
          project: project.trim(),
          ...(organizationId.trim() ? { organization_id: organizationId.trim() } : {}),
        },
        controller.signal,
      );
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      window.location.assign(result.authorization_url);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(getErrorMessage(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function confirmCandidate(candidate: TeambitionCandidate) {
    if (pending) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('confirm');
    setError('');
    setCallback(null);
    try {
      const result = await teambitionAdminApi.confirm(
        teamId,
        { candidate_id: candidate.candidate_id, version: candidate.version },
        controller.signal,
      );
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        replaceCandidate(result);
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(getErrorMessage(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function cancelCandidate(candidate: TeambitionCandidate) {
    if (pending) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('cancel');
    setError('');
    setCallback(null);
    try {
      const result = await teambitionAdminApi.cancel(
        teamId,
        { candidate_id: candidate.candidate_id, version: candidate.version },
        controller.signal,
      );
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        replaceCandidate(result);
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(getErrorMessage(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function previewActivation(candidate: TeambitionCandidate, refresh = false) {
    if (
      pending ||
      candidate.status !== 'confirmed' ||
      !candidate.project ||
      status?.configured ||
      status?.management_source !== 'none'
    ) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('preview');
    setError('');
    setActivationError('');
    if (!refresh) setActivationNotice('');
    try {
      const result = await teambitionActivationApi.preview(
        teamId,
        { candidate_id: candidate.candidate_id, version: candidate.version },
        { project_id: candidate.project.id, organization_id: candidate.project.organization_id },
        controller.signal,
      );
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setActivation({ candidate, preview: result });
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        const message = activationErrorText(requestError, zh);
        if (refresh) setActivationError(message);
        else setError(message);
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function activateCandidate() {
    if (pending || !activation) return;
    const current = activation;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('activate');
    setActivationError('');
    try {
      const result = await teambitionActivationApi.activate(
        teamId,
        {
          candidate_id: current.candidate.candidate_id,
          version: current.candidate.version,
          expected_revision: current.preview.configuration_revision,
        },
        {
          project_id: current.preview.project.id,
          organization_id: current.preview.project.organization_id,
        },
        controller.signal,
      );
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      setActivation(null);
      setActivationNotice(
        zh
          ? `已激活 ${result.default_project_id}，配置版本 ${result.configuration_revision}，请求编号 ${result.audit.request_id}。`
          : `Activated ${result.default_project_id} at configuration revision ${result.configuration_revision}. Request ${result.audit.request_id}.`,
      );
      await loadStatus();
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setActivationError(activationErrorText(requestError, zh));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  const candidate = status?.can_manage ? status.candidate : null;
  const callbackRejected =
    callback !== null &&
    status !== null &&
    (callback.outcome === 'rejected' ||
      !candidate ||
      candidate.candidate_id !== callback.candidateId ||
      (callback.outcome === 'validated' &&
        !['validated', 'confirmed'].includes(candidate.status)) ||
      (callback.outcome === 'failed' && candidate.status !== 'failed'));
  const callbackFailure = callback?.outcome === 'failed'
    ? failureCode(callback.reason)
    : callback?.outcome === 'rejected'
      ? failureCode(callback.reason)
      : null;
  const sourceLabel = status?.configured
    ? status.default_project_id
      ? `Teambition · ${status.default_project_id}`
      : t('team.taskSource.legacyNative')
    : t('team.taskSource.native');
  const busy = pending !== null;

  return (
    <section className="_memory-panel-card _memory-task-source" aria-labelledby="task-source-title">
      <div className="_memory-task-source-heading">
        <div className="_memory-task-source-heading-icon"><Link2 size={18} /></div>
        <div className="_memory-task-source-heading-copy">
          <h2 id="task-source-title">{t('team.taskSource.title')}</h2>
          <p>{t('team.taskSource.subtitle')}</p>
        </div>
        <Button
          type="text"
          className="_memory-task-source-refresh"
          disabled={busy}
          onClick={() => {
            setCallback(null);
            setActivation(null);
            setActivationError('');
            setActivationNotice('');
            setChangeImpactOpen(false);
            setChangeTargetOpen(false);
            setMigrationOpen(false);
            setRollbackOpen(false);
            setChangeScope(null);
            clearChangeCandidate();
            setDisconnectScope(null);
            void loadStatus();
          }}
          title={t('team.taskSource.refresh')}
          aria-label={t('team.taskSource.refresh')}
        >
          <RefreshCw size={16} className={pending === 'status' ? 'is-spinning' : undefined} />
        </Button>
      </div>

      {status === null && pending === 'status' && !error && (
        <p role="status" className="_memory-task-source-muted">
          {t('team.taskSource.loading')}
        </p>
      )}
      {error && <Alert type="error">{error}</Alert>}
      {activationNotice && <Alert type="success">{activationNotice}</Alert>}

      {status && (
        <>
          <dl className="_memory-task-source-summary">
            <div>
              <dt>{t('team.taskSource.current')}</dt>
              <dd>{sourceLabel}</dd>
            </div>
            <div>
              <dt>{t('team.taskSource.managementSource')}</dt>
              <dd className="_memory-task-source-management">
                <span>
                  {status.management_source === 'deployment'
                    ? zh ? '由部署配置管理' : 'Managed by deployment configuration'
                    : t(`team.taskSource.source.${status.management_source}`)}
                </span>
                {status.management_source === 'deployment' && status.can_manage && (
                  <Button
                    type="text"
                    className="_memory-task-source-migration-link"
                    disabled={busy || !status.default_project_id}
                    onClick={() => {
                      setActivationNotice('');
                      setMigrationOpen(true);
                    }}
                  >
                    <ArrowRightLeft size={14} /> {zh ? '迁移到页面管理' : 'Migrate to page management'}
                  </Button>
                )}
                {rollbackEligible && status.management_source === 'page' && status.can_manage && (
                  <Button
                    type="text"
                    className="_memory-task-source-migration-link"
                    disabled={busy || status.configuration_revision === undefined}
                    onClick={() => {
                      setActivationNotice('');
                      setRollbackOpen(true);
                    }}
                  >
                    <RotateCcw size={14} /> {zh ? '恢复部署管理' : 'Restore deployment management'}
                  </Button>
                )}
              </dd>
            </div>
            <div>
              <dt>{t('team.taskSource.personalAuthorization')}</dt>
              <dd>{t(status.connected ? 'team.taskSource.connected' : 'team.taskSource.disconnected')}</dd>
            </div>
          </dl>

          {status.configured && status.can_manage && (
            <>
              <div className="_memory-task-source-change-action">
                <Button disabled={busy} onClick={() => setChangeImpactOpen(true)}>
                  <FileSearch size={16} /> {zh ? '预览变更影响' : 'Preview change impact'}
                </Button>
                {status.management_source === 'page' && (
                  <>
                    <Button
                      disabled={busy || status.configuration_revision === undefined || !status.project?.organization_id}
                      onClick={() => {
                        setActivationNotice('');
                        setChangeTargetOpen(true);
                      }}
                    >
                      <ArrowRightLeft size={16} /> {zh ? '更换项目' : 'Change project'}
                    </Button>
                    <Button
                      disabled={busy || status.configuration_revision === undefined}
                      onClick={() => {
                        setActivationNotice('');
                        if (status.configuration_revision !== undefined) {
                        setDisconnectScope({
                          teamId,
                          revision: status.configuration_revision,
                        });
                        }
                      }}
                    >
                      <Unlink size={16} /> {zh ? '解除团队关联' : 'Disconnect team association'}
                    </Button>
                  </>
                )}
              </div>
              {status.management_source === 'page' && (
                <p className="_memory-task-source-change-note">
                  {zh
                    ? '更换或解除团队关联会改变全体成员的任务来源。个人断开只撤销本人授权，可在工作台操作，不改变团队关联；解除还会清理本团队授权。'
                    : 'Project changes and team disconnect change the task source for every member. A personal disconnect only revokes your own authorization in the workbench and leaves the team association unchanged. Team disconnect also removes this team’s grants.'}
                </p>
              )}
            </>
          )}

          {!status.can_manage && (
            <Alert type="info">{t('team.taskSource.readOnly')}</Alert>
          )}
          {status.can_manage && !status.oauth_available && (
            <Alert type="info">{t('team.taskSource.oauthUnavailable')}</Alert>
          )}
          {callbackRejected && (
            <Alert type="error">{failureMessage(callbackFailure)}</Alert>
          )}

          {status.configured && (
            <>
              <TeambitionStatusMapping
                key={`${teamId}-${status.management_source}-${status.default_project_id ?? 'native'}`}
                teamId={teamId}
                statusNames={statusNames}
                statusNamesState={statusNamesState}
                guideStage={mappingGuideStage}
                onPublished={refreshStatusDefaults}
              />
              <TeambitionStatusDefaults
                key={`${teamId}-${status.default_project_id ?? 'native'}-${statusDefaultsRevision}`}
                teamId={teamId}
                statusNames={statusNames}
                statusNamesState={statusNamesState}
                statusNamesAttempt={statusNamesAttemptValue}
                managementSource={status.management_source}
                onConfigureStage={configureStatusMapping}
                onRetryStatusNames={retryStatusNames}
              />
            </>
          )}

          {candidate && (
            <div className="_memory-task-source-candidate">
              <div className="_memory-task-source-candidate-title">
                <h3>{t('team.taskSource.candidate.title')}</h3>
                <span role="status" data-state={candidate.status}>
                  {t(`team.taskSource.candidate.${candidate.status}`)}
                </span>
              </div>
              {candidate.status === 'validated' && !callbackRejected && (
                <Alert type="success">{t('team.taskSource.validatedNotice')}</Alert>
              )}
              {candidate.status === 'confirmed' && !callbackRejected && (
                <Alert type="success">{t('team.taskSource.confirmedNotice')}</Alert>
              )}
              {candidate.status === 'cancelled' && !callbackRejected && (
                <Alert type="info">{t('team.taskSource.cancelledNotice')}</Alert>
              )}
              {candidate.status === 'authorization_pending' && !callbackRejected && (
                <Alert type="info">{t('team.taskSource.pendingNotice')}</Alert>
              )}
              {candidate.status === 'failed' && !callbackRejected && (
                <Alert type="error">{failureMessage(candidate.failure?.code ?? null)}</Alert>
              )}
              {candidate.project && candidate.status !== 'cancelled' && (
                <dl className="_memory-task-source-project">
                  <div>
                    <dt>{t('team.taskSource.candidate.projectName')}</dt>
                    <dd>{candidate.project.name}</dd>
                  </div>
                  <div>
                    <dt>{t('team.taskSource.candidate.projectId')}</dt>
                    <dd>{candidate.project.id}</dd>
                  </div>
                  <div>
                    <dt>{t('team.taskSource.candidate.organizationId')}</dt>
                    <dd>{candidate.project.organization_id}</dd>
                  </div>
                  <div>
                    <dt>{t('team.taskSource.candidate.prefix')}</dt>
                    <dd>{candidate.project.unique_id_prefix}</dd>
                  </div>
                </dl>
              )}
              {['authorization_pending', 'validated', 'confirmed'].includes(candidate.status) && (
                <div className="_memory-task-source-candidate-actions">
                  {candidate.status === 'validated' && (
                    <Button
                      type="primary"
                      disabled={busy}
                      loading={pending === 'confirm'}
                      onClick={() => void confirmCandidate(candidate)}
                    >
                      <Check size={16} /> {t('team.taskSource.confirm')}
                    </Button>
                  )}
                  {candidate.status === 'confirmed' &&
                    !status.configured &&
                    status.management_source === 'none' &&
                    candidate.project && (
                      <Button
                        type="primary"
                        disabled={busy}
                        loading={pending === 'preview'}
                        onClick={() => void previewActivation(candidate)}
                      >
                        <Check size={16} /> {zh ? '预览首次激活' : 'Preview first activation'}
                      </Button>
                    )}
                  <Button
                    disabled={busy}
                    loading={pending === 'cancel'}
                    onClick={() => void cancelCandidate(candidate)}
                  >
                    <X size={16} /> {t('team.taskSource.cancel')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {status.can_manage &&
            status.oauth_available &&
            !(status.configured && status.management_source === 'page') && (
            <Form className="_memory-task-source-form">
              <div className="_memory-task-source-form-copy">
                <h3>{t('team.taskSource.candidate.title')}</h3>
                <p>{t('team.taskSource.candidate.description')}</p>
              </div>
              <div className="_memory-task-source-form-grid">
                <Form.Item label={t('team.taskSource.projectLabel')} required>
                  <Input
                    name="teambition-project"
                    size="full"
                    value={project}
                    onChange={setProject}
                    disabled={busy}
                    placeholder={t('team.taskSource.projectPlaceholder')}
                  />
                </Form.Item>
                <Form.Item label={t('team.taskSource.organizationLabel')}>
                  <Input
                    name="teambition-organization"
                    size="full"
                    value={organizationId}
                    onChange={setOrganizationId}
                    disabled={busy}
                    placeholder={t('team.taskSource.organizationPlaceholder')}
                  />
                </Form.Item>
                <Button
                  type="primary"
                  disabled={busy || !project.trim()}
                  loading={pending === 'start'}
                  onClick={() => void startCandidate()}
                >
                  <ExternalLink size={16} /> {t('team.taskSource.start')}
                </Button>
              </div>
            </Form>
          )}
        </>
      )}

      {activation && (
        <TeambitionActivationDialog
          preview={activation.preview}
          pending={pending === 'preview' || pending === 'activate'}
          error={activationError}
          onCancel={() => {
            if (pending) return;
            setActivation(null);
            setActivationError('');
          }}
          onRefresh={() => void previewActivation(activation.candidate, true)}
          onConfirm={() => void activateCandidate()}
        />
      )}
      {changeImpactOpen && (
        <TeambitionChangeImpactDialog teamId={teamId} onClose={() => setChangeImpactOpen(false)} />
      )}
      {migrationOpen && status?.management_source === 'deployment' && status.default_project_id && (
        <TeambitionManagementMigrationDialog
          teamId={teamId}
          projectIds={status.project_ids ?? [status.default_project_id]}
          defaultProjectId={status.default_project_id}
          onClose={() => setMigrationOpen(false)}
          onResultUnknown={async () => {
            setMigrationOpen(false);
            await loadStatus();
          }}
          onSucceeded={async (result) => {
            setMigrationOpen(false);
            setActivationNotice(
              zh
                ? `已迁移到页面管理，仅保留 ${result.default_project_id}，配置版本 ${result.configuration_revision}，请求编号 ${result.audit.request_id}。${result.status_mapping.state === 'published' ? '已采用现有共享映射。' : '原部署映射已保留为草稿，尚未生效，可在共享状态映射中核对并发布。'}移除项目的旧会话须重新选择任务或暂不绑定。`
                : `Migrated to page management with only ${result.default_project_id} at revision ${result.configuration_revision}. Request ${result.audit.request_id}. ${result.status_mapping.state === 'published' ? 'The existing shared mapping is active.' : 'The deployment mapping is retained as an inactive draft. Review and publish it in Shared status mapping.'} Old sessions for removed projects require a current task selection or no task before continuing.`,
            );
            refreshStatusDefaults();
            await loadStatus();
          }}
        />
      )}
      {rollbackOpen && rollbackEligible && status?.management_source === 'page' && status.can_manage && (
        <TeambitionManagementRollbackDialog
          teamId={teamId}
          onClose={() => setRollbackOpen(false)}
          onResultUnknown={async () => {
            setRollbackOpen(false);
            await loadStatus();
          }}
          onSucceeded={async (result) => {
            setRollbackOpen(false);
            setActivationNotice(
              zh
                ? `已恢复部署管理，${result.default_project_id ? `默认项目 ${result.default_project_id}` : `部署项目 ${result.project_ids.join('、')}`}，配置版本 ${result.configuration_revision}，请求编号 ${result.audit.request_id}。已清除的个人授权不会恢复，请按本人权限重新授权；旧会话仅供追溯，继续工作前请重新选择任务或暂不绑定。`
                : `Deployment management is active with ${result.default_project_id ? `default project ${result.default_project_id}` : `projects ${result.project_ids.join(', ')}`} at revision ${result.configuration_revision}. Request ${result.audit.request_id}. Cleared personal authorizations were not restored. Authorize again with your own permissions. Old sessions remain historical context; select a current task or no task before continuing.`,
            );
            refreshStatusDefaults();
            await loadStatus();
          }}
        />
      )}
      {changeTargetOpen && status?.management_source === 'page' && status.default_project_id && status.project?.organization_id && (
        <TeambitionProjectChangeDialog
          teamId={teamId}
          currentProject={{ id: status.default_project_id, organizationId: status.project.organization_id }}
          connected={status.connected}
          oauthAvailable={status.oauth_available}
          candidate={status.candidate}
          onCandidateChange={replaceCandidate}
          onCandidateStarted={(candidateId) => rememberChangeCandidate(teamId, candidateId)}
          onClose={() => {
            setChangeTargetOpen(false);
            clearChangeCandidate();
          }}
          onPreview={(target) => {
            if (status.configuration_revision === undefined) return;
            const candidate = status.candidate?.status === 'confirmed' &&
              status.candidate.project?.id === target.target_project.id
              ? status.candidate
              : null;
            if (target.authorization_mode === 'candidate' && !candidate) return;
            setChangeScope({
              teamId,
              revision: status.configuration_revision,
              target,
              ...(target.authorization_mode === 'candidate' && candidate
                ? { candidateId: candidate.candidate_id, candidateVersion: candidate.version }
                : {}),
            });
            setChangeTargetOpen(false);
          }}
        />
      )}
      {changeScope?.teamId === teamId && (
        <TeambitionChangeImpactDialog
          teamId={teamId}
          onClose={() => setChangeScope(null)}
          change={{
            expectedRevision: changeScope.revision,
            target: changeScope.target,
            candidateId: changeScope.candidateId,
            candidateVersion: changeScope.candidateVersion,
            onSucceeded: async (result) => {
              clearChangeCandidate();
              setActivationNotice(
                zh
                  ? `已切换到 ${result.project.name}（${result.default_project_id}），配置版本 ${result.configuration_revision}，请求编号 ${result.audit.request_id}。旧会话仅供追溯，继续工作前请重新选择任务或暂不绑定。`
                  : `Switched to ${result.project.name} (${result.default_project_id}) at revision ${result.configuration_revision}. Request ${result.audit.request_id}. Old sessions are historical context. Select a current task or no task before continuing.`,
              );
              refreshStatusDefaults();
              await loadStatus();
            },
            onResultUnknown: loadStatus,
            onTargetInvalidated: async () => {
              setChangeScope(null);
              setChangeTargetOpen(true);
              await loadStatus();
            },
          }}
        />
      )}
      {disconnectScope?.teamId === teamId && (
        <TeambitionChangeImpactDialog
          teamId={teamId}
          onClose={() => setDisconnectScope(null)}
          disconnect={{
            expectedRevision: disconnectScope.revision,
            onSucceeded: async (result) => {
              setActivationNotice(
                zh
                  ? `已解除 ${result.project.id}，恢复 Memhub 原生任务；清理本团队授权 ${result.grants_removed} 份，请求编号 ${result.audit.request_id}。继续工作前请重新选择任务或暂不绑定。`
                  : `Disconnected ${result.project.id} and restored Memhub native tasks. Removed ${result.grants_removed} team grant(s). Request ${result.audit.request_id}. Select a current task or no task before continuing.`,
              );
              await loadStatus();
            },
            onResultUnknown: loadStatus,
          }}
        />
      )}
    </section>
  );
}

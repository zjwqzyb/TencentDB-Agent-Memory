import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Form, Input } from 'tea-component';
import { Check, ExternalLink, Link2, RefreshCw, X } from 'lucide-react';
import {
  teambitionAdminApi,
  type TeambitionCandidate,
  type TeambitionCandidateFailureCode,
  type TeambitionManagementStatus,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import { getErrorMessage } from '@/lib/error-message';
import TeambitionStatusDefaults from './TeambitionStatusDefaults';
import './teambition-task-source.css';

type PendingAction = 'status' | 'start' | 'confirm' | 'cancel' | null;
type CandidateCallback = {
  candidateId: string | null;
  outcome: 'validated' | 'failed' | 'rejected';
  reason: string | null;
};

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
  const { t } = useTranslation();
  const [status, setStatus] = useState<TeambitionManagementStatus | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [project, setProject] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [callback, setCallback] = useState<CandidateCallback | null>(null);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const callbackConsumed = useRef(false);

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

  function replaceCandidate(candidate: TeambitionCandidate) {
    setStatus((current) => (current ? { ...current, candidate } : current));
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

      {status && (
        <>
          <dl className="_memory-task-source-summary">
            <div>
              <dt>{t('team.taskSource.current')}</dt>
              <dd>{sourceLabel}</dd>
            </div>
            <div>
              <dt>{t('team.taskSource.managementSource')}</dt>
              <dd>{t(`team.taskSource.source.${status.management_source}`)}</dd>
            </div>
            <div>
              <dt>{t('team.taskSource.personalAuthorization')}</dt>
              <dd>{t(status.connected ? 'team.taskSource.connected' : 'team.taskSource.disconnected')}</dd>
            </div>
          </dl>

          {!status.can_manage && (
            <Alert type="info">{t('team.taskSource.readOnly')}</Alert>
          )}
          {status.can_manage && !status.oauth_available && (
            <Alert type="info">{t('team.taskSource.oauthUnavailable')}</Alert>
          )}
          {callbackRejected && (
            <Alert type="error">{failureMessage(callbackFailure)}</Alert>
          )}

          {status.configured && <TeambitionStatusDefaults teamId={teamId} />}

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

          {status.can_manage && status.oauth_available && (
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
    </section>
  );
}

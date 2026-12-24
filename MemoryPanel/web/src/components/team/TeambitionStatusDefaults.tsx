import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Select } from 'tea-component';
import { ArrowRightLeft, RefreshCw, Settings2, X } from 'lucide-react';
import {
  teambitionStatusDefaultsApi,
  type TeambitionIssueStage,
  type TeambitionManagementStatus,
  type TeambitionStatusDefaultsView,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import { getErrorMessage } from '@/lib/error-message';
import {
  createStatusDisplayNameForState,
  type TeambitionStatusNamesState,
} from './teambition-status-name';

type PendingAction = {
  action: 'set' | 'clear';
  stage: TeambitionIssueStage;
} | null;

const STATUS_NAMES_RETRY_DELAY_MS = 12_000;

export default function TeambitionStatusDefaults({
  teamId,
  statusNames = {},
  statusNamesState = 'idle',
  statusNamesAttempt,
  managementSource,
  onConfigureStage,
  onRetryStatusNames,
}: {
  teamId: string;
  statusNames?: Record<string, string>;
  statusNamesState?: TeambitionStatusNamesState;
  statusNamesAttempt: number;
  managementSource: TeambitionManagementStatus['management_source'];
  onConfigureStage: (stage: TeambitionIssueStage) => void;
  onRetryStatusNames: () => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<TeambitionStatusDefaultsView | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [statusNamesRetryReady, setStatusNamesRetryReady] = useState(false);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setError('');
    try {
      const result = await teambitionStatusDefaultsApi.view(teamId, controller.signal);
      if (sequence === requestSequence.current && !controller.signal.aborted) setView(result);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(getErrorMessage(requestError));
      }
    }
  }, [teamId]);

  useEffect(() => {
    void load();
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    setStatusNamesRetryReady(false);
    if (statusNamesState !== 'loading') return;
    const timeout = window.setTimeout(
      () => setStatusNamesRetryReady(true),
      STATUS_NAMES_RETRY_DELAY_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [statusNamesAttempt, statusNamesState]);

  async function changeDefault(stage: TeambitionIssueStage, statusId: string | null) {
    if (pending) return;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending({ action: statusId === null ? 'clear' : 'set', stage });
    setError('');
    try {
      const result =
        statusId === null
          ? await teambitionStatusDefaultsApi.clear(teamId, { stage }, controller.signal)
          : await teambitionStatusDefaultsApi.set(
              teamId,
              { stage, status_id: statusId },
              controller.signal,
            );
      if (sequence === requestSequence.current && !controller.signal.aborted) setView(result);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(getErrorMessage(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  function retryNames() {
    setStatusNamesRetryReady(false);
    onRetryStatusNames();
  }

  if (!view && !error) {
    return (
      <p role="status" className="_memory-task-source-muted">
        {t('team.taskSource.defaults.loading')}
      </p>
    );
  }
  if (view && !view.configured) return null;

  const allStatusIds = (view?.stages ?? []).flatMap((stage) => [
    ...stage.candidates,
    ...(stage.default_status_id ? [stage.default_status_id] : []),
  ]);
  const displayStatusName = createStatusDisplayNameForState(
    statusNamesState,
    statusNames,
    t('team.taskSource.defaults.namesLoading'),
    t('team.taskSource.defaults.nameUnavailable'),
    allStatusIds,
  );
  const namesLoading = statusNamesState === 'loading';
  const namesIncomplete = allStatusIds.some((statusId) => !statusNames[statusId]?.trim());

  return (
    <section className="_memory-task-source-defaults" aria-labelledby="status-defaults-title">
      <div className="_memory-task-source-defaults-heading">
        <h3 id="status-defaults-title">{t('team.taskSource.defaults.title')}</h3>
        <p>{t('team.taskSource.defaults.description')}</p>
      </div>
      {error && <Alert type="error">{error}</Alert>}
      {statusNamesState === 'unauthorized' && (
        <Alert type="info">{t('team.taskSource.defaults.namesUnauthorized')}</Alert>
      )}
      {!namesLoading && (
        statusNamesState === 'empty' ||
        statusNamesState === 'error' ||
        (statusNamesState === 'ready' && namesIncomplete)
      ) && (
        <Alert type="warning">
          <div className="_memory-task-source-management">
            <span>{t('team.taskSource.defaults.namesRetryGuidance')}</span>
            <Button onClick={retryNames}>
              <RefreshCw size={15} />
              {t('team.taskSource.defaults.namesRetry')}
            </Button>
          </div>
        </Alert>
      )}
      {namesLoading && (
        <Alert type="info">
          {statusNamesRetryReady ? (
            <div className="_memory-task-source-management">
              <span role="status">{t('team.taskSource.defaults.namesReading')}</span>
              <Button onClick={retryNames}>
                <RefreshCw size={15} />
                {t('team.taskSource.defaults.namesRetry')}
              </Button>
            </div>
          ) : (
            <span role="status">{t('team.taskSource.defaults.namesReading')}</span>
          )}
        </Alert>
      )}
      <div className="_memory-task-source-default-list">
        {view?.stages.map((stage) => {
          const stageName = t(`team.taskSource.stage.${stage.stage}`);
          const changing = pending?.stage === stage.stage;
          const inactiveDefault = stage.default_status_id !== null && !stage.default_effective;
          const defaultStatusName = stage.default_status_id
            ? displayStatusName(stage.default_status_id)
            : '';
          const uniqueCandidateName = stage.candidates.length === 1
            ? displayStatusName(stage.candidates[0]!)
            : '';
          const resolution = inactiveDefault
            ? t('team.taskSource.defaults.inactive', { status: defaultStatusName })
            : stage.resolution === 'team_default'
              ? t('team.taskSource.defaults.teamDefault', { status: defaultStatusName })
              : stage.resolution === 'unique_candidate'
                ? t('team.taskSource.defaults.uniqueNamed', { status: uniqueCandidateName })
                : stage.resolution === 'ambiguous'
                  ? t('team.taskSource.defaults.ambiguous')
                  : t('team.taskSource.defaults.unmapped');
          return (
            <div className="_memory-task-source-default-row" key={stage.stage}>
              <div className="_memory-task-source-default-stage">
                <strong>{stageName}</strong>
                {!view.can_manage && stage.candidates.length > 0 && (
                  <span className="_memory-task-source-default-candidates">
                    {stage.candidates.map((statusId) => (
                      <span key={statusId} title={statusId}>{displayStatusName(statusId)}</span>
                    ))}
                  </span>
                )}
              </div>
              <span
                className="_memory-task-source-default-resolution"
                data-state={inactiveDefault ? 'inactive' : stage.resolution}
                title={stage.default_status_id ?? (
                  stage.resolution === 'unique_candidate' ? stage.candidates[0] : undefined
                )}
              >
                {resolution}
              </span>
              {stage.resolution === 'unmapped' ? (
                view.can_manage ? (
                  <div className="_memory-task-source-default-actions">
                    <Button
                      type="text"
                      data-testid={`configure-status-mapping-${stage.stage}`}
                      onClick={() => onConfigureStage(stage.stage)}
                    >
                      {managementSource === 'deployment' ? <ArrowRightLeft size={15} /> : <Settings2 size={15} />}
                      {managementSource === 'deployment'
                        ? t('team.taskSource.defaults.migrateToConfigure')
                        : t('team.taskSource.defaults.configureFor', { stage: stageName })}
                    </Button>
                  </div>
                ) : (
                  <span className="_memory-task-source-default-guidance">
                    {managementSource === 'deployment'
                      ? t('team.taskSource.defaults.deploymentGuidance')
                      : t('team.taskSource.defaults.contactAdmin')}
                  </span>
                )
              ) : view.can_manage && stage.candidates.length > 0 ? (
                <div className="_memory-task-source-default-actions">
                  <Select
                    type="native"
                    size="full"
                    value={stage.default_effective ? (stage.default_status_id ?? '') : ''}
                    options={stage.candidates.map((statusId) => ({
                      value: statusId,
                      text: displayStatusName(statusId),
                      tooltip: statusId,
                    }))}
                    placeholder={t('team.taskSource.defaults.choose')}
                    disabled={pending !== null || namesLoading}
                    ref={(element) => {
                      if (element) {
                        element.title = stage.default_effective ? (stage.default_status_id ?? '') : '';
                      }
                    }}
                    data-testid={`default-status-${stage.stage}`}
                    aria-label={t('team.taskSource.defaults.setFor', { stage: stageName })}
                    onChange={(statusId) => void changeDefault(stage.stage, statusId)}
                  />
                  {stage.default_status_id !== null && (
                    <Button
                      type="text"
                      disabled={pending !== null}
                      loading={changing && pending?.action === 'clear'}
                      aria-label={t('team.taskSource.defaults.clearFor', { stage: stageName })}
                      title={t('team.taskSource.defaults.clear')}
                      onClick={() => void changeDefault(stage.stage, null)}
                    >
                      <X size={15} />
                    </Button>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

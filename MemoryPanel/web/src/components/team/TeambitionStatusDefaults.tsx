import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Select } from 'tea-component';
import { X } from 'lucide-react';
import {
  teambitionStatusDefaultsApi,
  type TeambitionIssueStage,
  type TeambitionStatusDefaultsView,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import { getErrorMessage } from '@/lib/error-message';

type PendingAction = {
  action: 'set' | 'clear';
  stage: TeambitionIssueStage;
} | null;

export default function TeambitionStatusDefaults({ teamId }: { teamId: string }) {
  const { t } = useTranslation();
  const [view, setView] = useState<TeambitionStatusDefaultsView | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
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

  if (!view && !error) {
    return (
      <p role="status" className="_memory-task-source-muted">
        {t('team.taskSource.defaults.loading')}
      </p>
    );
  }
  if (view && !view.configured) return null;

  return (
    <section className="_memory-task-source-defaults" aria-labelledby="status-defaults-title">
      <div className="_memory-task-source-defaults-heading">
        <h3 id="status-defaults-title">{t('team.taskSource.defaults.title')}</h3>
        <p>{t('team.taskSource.defaults.description')}</p>
      </div>
      {error && <Alert type="error">{error}</Alert>}
      <div className="_memory-task-source-default-list">
        {view?.stages.map((stage) => {
          const stageName = t(`team.taskSource.stage.${stage.stage}`);
          const changing = pending?.stage === stage.stage;
          const inactiveDefault = stage.default_status_id !== null && !stage.default_effective;
          const resolution = inactiveDefault
            ? t('team.taskSource.defaults.inactive', { status: stage.default_status_id })
            : stage.resolution === 'team_default'
              ? t('team.taskSource.defaults.teamDefault', { status: stage.default_status_id })
              : stage.resolution === 'unique_candidate'
                ? t('team.taskSource.defaults.unique')
                : stage.resolution === 'ambiguous'
                  ? t('team.taskSource.defaults.ambiguous')
                  : t('team.taskSource.defaults.unmapped');
          return (
            <div className="_memory-task-source-default-row" key={stage.stage}>
              <div className="_memory-task-source-default-stage">
                <strong>{stageName}</strong>
                <span>
                  {stage.candidates.length > 0
                    ? stage.candidates.join('、')
                    : t('team.taskSource.defaults.noCandidates')}
                </span>
              </div>
              <span
                className="_memory-task-source-default-resolution"
                data-state={inactiveDefault ? 'inactive' : stage.resolution}
              >
                {resolution}
              </span>
              {view.can_manage && stage.candidates.length > 0 && (
                <div className="_memory-task-source-default-actions">
                  <Select
                    type="native"
                    size="full"
                    value={stage.default_effective ? (stage.default_status_id ?? '') : ''}
                    options={stage.candidates.map((status) => ({ value: status, text: status }))}
                    placeholder={t('team.taskSource.defaults.choose')}
                    disabled={pending !== null}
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
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

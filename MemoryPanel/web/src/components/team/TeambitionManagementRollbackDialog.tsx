import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Checkbox, Form, Input, Modal } from 'tea-component';
import { Check, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import { getErrorMessage } from '@/lib/error-message';
import {
  teambitionManagementRollbackApi,
  type TeambitionRollbackProjectCheck,
  type TeambitionManagementRollbackPreview,
  type TeambitionManagementRollbackResult,
} from './teambition-management-rollback-api';
import { OperationList } from './TeambitionChangeImpactDialog';
import './teambition-management-migration.css';
import './teambition-management-rollback.css';

const ERROR_TEXT: Record<string, [string, string]> = {
  TB_OAUTH_DISABLED: ['Teambition 当前不可用，最近有效配置保持不变。', 'Teambition is unavailable. The last valid configuration remains active.'],
  TB_MANAGEMENT_FORBIDDEN: ['只有当前团队的有效所有者或管理员可以恢复部署管理。', 'Only an active owner or administrator of this team can restore deployment management.'],
  TB_CONFIGURATION_STORE_INVALID: ['配置损坏或读取异常，已阻止回滚，最近有效配置保持不变。', 'The configuration is damaged or unavailable. Rollback is blocked and the last valid configuration remains active.'],
  TB_COLLABORATION_STORE_INVALID: ['领取或未决写入无法核实，已阻止回滚，最近有效配置保持不变。', 'Claims or pending writes cannot be verified. Rollback is blocked and the last valid configuration remains active.'],
  TB_MIGRATION_MARKER_REQUIRED: ['未找到本团队的迁移标记，不能推断或恢复部署管理。', 'This team has no migration marker. Deployment management cannot be inferred or restored.'],
  TB_ROLLBACK_ALREADY_APPLIED: ['部署管理已经生效，请刷新任务来源。', 'Deployment management is already active. Refresh the task source.'],
  TB_CONFIGURATION_CHANGED: ['配置版本已变化，请刷新并重新核对全部影响。', 'The configuration changed. Refresh and review all impacts again.'],
  TB_DEPLOYMENT_SCOPE_CHANGED: ['部署组织或项目范围已变化，请刷新并重新核对。', 'The deployment organization or project scope changed. Refresh and review it again.'],
  TB_DEPLOYMENT_SCOPE_UNAVAILABLE: ['当前没有可恢复的部署项目范围，请由部署方核对后刷新。', 'No deployment project scope is available. Ask the deployment maintainer to review it, then refresh.'],
  TB_STATUS_MAPPING_CHANGED: ['部署状态映射已变化，请刷新并重新核对默认状态变化。', 'The deployment status mapping changed. Refresh and review the default status changes again.'],
  TB_ROLLBACK_PROJECTS_UNCONFIRMED: ['请逐项核对来源项目和恢复项目的影响。', 'Review the impact for every source and restored project.'],
  TB_MIGRATION_CLAIMS_ACTIVE: ['仍有有效领取，请先完成或释放，确认不能绕过。', 'Active claims remain. Complete or release them first. Confirmation cannot bypass this check.'],
  TB_MIGRATION_PENDING_WRITE_CONFIRMATION_REQUIRED: ['请核对全部未决写入，提供确认编号和原因后再提交。', 'Review every pending write and provide its confirmation IDs and a reason before submitting.'],
  TB_CONFIGURATION_WRITE_FAILED: ['保存失败，最近有效配置和任务来源保持不变。', 'Saving failed. The last valid configuration and task source remain active.'],
};

const CONFLICT_CODES = new Set([
  'TB_CONFIGURATION_CHANGED',
  'TB_DEPLOYMENT_SCOPE_CHANGED',
  'TB_DEPLOYMENT_SCOPE_UNAVAILABLE',
  'TB_STATUS_MAPPING_CHANGED',
  'TB_ROLLBACK_ALREADY_APPLIED',
  'TB_ROLLBACK_PROJECTS_UNCONFIRMED',
  'TB_MIGRATION_CLAIMS_ACTIVE',
  'TB_MIGRATION_PENDING_WRITE_CONFIRMATION_REQUIRED',
]);

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.rawMessage?.trim() ?? '' : '';
}

export default function TeambitionManagementRollbackDialog({
  teamId,
  onClose,
  onSucceeded,
  onResultUnknown,
}: {
  teamId: string;
  onClose: () => void;
  onSucceeded: (result: TeambitionManagementRollbackResult) => void | Promise<void>;
  onResultUnknown: () => void | Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = (cn: string, en: string) => (zh ? cn : en);
  const [preview, setPreview] = useState<TeambitionManagementRollbackPreview | null>(null);
  const [pending, setPending] = useState<'preview' | 'commit' | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [unknownRequestId, setUnknownRequestId] = useState('');
  const [reviewedProjectIds, setReviewedProjectIds] = useState<Set<string>>(new Set());
  const [finalAccepted, setFinalAccepted] = useState(false);
  const [pendingWriteReason, setPendingWriteReason] = useState('');
  const bodyRef = useRef<HTMLElement | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const lastSubmission = useRef<{ body: string; requestId: string } | null>(null);

  const loadPreview = useCallback(async () => {
    const controller = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = controller;
    setPending('preview');
    setError('');
    setConflict(false);
    try {
      const result = await teambitionManagementRollbackApi.preview(teamId, controller.signal);
      if (controller.signal.aborted) return;
      setPreview(result);
      setReviewedProjectIds(new Set());
      setFinalAccepted(false);
      setPendingWriteReason('');
      lastSubmission.current = null;
    } catch (requestError) {
      if (!controller.signal.aborted) {
        const code = errorCode(requestError);
        const text = ERROR_TEXT[code];
        setError(text ? text[zh ? 0 : 1] : getErrorMessage(requestError));
        setConflict(CONFLICT_CODES.has(code));
      }
    } finally {
      if (!controller.signal.aborted) setPending(null);
    }
  }, [teamId, zh]);

  useEffect(() => {
    void loadPreview();
    return () => activeRequest.current?.abort();
  }, [loadPreview]);
  useEffect(() => {
    if (error || unknownRequestId) bodyRef.current?.scrollTo({ top: 0 });
  }, [error, unknownRequestId]);

  const checks = useMemo(() => new Map(
    preview?.project_checks.map((check) => [check.project_id, check]) ?? [],
  ), [preview]);
  const leavingChecks = preview?.leaving_project_ids.map((id) => checks.get(id)).filter(
    (check): check is TeambitionRollbackProjectCheck => !!check,
  ) ?? [];
  const restoredChecks = preview?.deployment.project_ids.map((id) => checks.get(id)).filter(
    (check): check is TeambitionRollbackProjectCheck => !!check,
  ) ?? [];
  const pendingWrites = preview?.project_checks.flatMap((check) => check.pending_writes) ?? [];
  const projectClaims = preview?.project_checks.some((check) => check.active_claims.length > 0) ?? false;
  const nativeClaims = preview?.native_task_checks.claimed ?? [];
  const hasClaims = projectClaims || nativeClaims.length > 0 || !!preview?.blocking.active_claims;
  const allProjectsReviewed = !!preview && preview.project_checks.every(
    (check) => reviewedProjectIds.has(check.project_id),
  );
  const reasonReady = pendingWrites.length === 0 || pendingWriteReason.trim().length > 0;
  const canCommit = !!preview && !pending && !conflict && !unknownRequestId &&
    !hasClaims && allProjectsReviewed && finalAccepted && reasonReady;

  async function commit() {
    if (!preview || !canCommit) return;
    const confirmationIds = [...new Set(pendingWrites.map((write) => write.confirmation_id))];
    const input = {
      request_id: '',
      expected_revision: preview.configuration_revision,
      expected_migration_request_id: preview.migration_marker.request_id,
      expected_organization_id: preview.deployment.organization_id,
      expected_project_ids: preview.deployment.project_ids,
      expected_default_project_id: preview.deployment.default_project_id,
      expected_status_map: preview.deployment.status_map,
      confirmed_project_ids: [...new Set([...preview.deployment.project_ids, ...preview.leaving_project_ids])],
      pending_write_confirmation_ids: confirmationIds,
      ...(confirmationIds.length > 0 ? { pending_write_reason: pendingWriteReason.trim() } : {}),
    };
    const comparableBody = JSON.stringify({ ...input, request_id: undefined });
    const requestId = lastSubmission.current?.body === comparableBody
      ? lastSubmission.current.requestId
      : crypto.randomUUID();
    lastSubmission.current = { body: comparableBody, requestId };
    input.request_id = requestId;
    const controller = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = controller;
    setPending('commit');
    setError('');
    setConflict(false);
    try {
      const result = await teambitionManagementRollbackApi.commit(teamId, input, preview, controller.signal);
      if (controller.signal.aborted) return;
      await onSucceeded(result);
    } catch (requestError) {
      if (controller.signal.aborted) return;
      if (requestError instanceof ApiError) {
        const code = errorCode(requestError);
        const text = ERROR_TEXT[code];
        setError(text ? text[zh ? 0 : 1] : getErrorMessage(requestError));
        setConflict(CONFLICT_CODES.has(code));
      } else {
        setUnknownRequestId(requestId);
        setError(w(
          `提交结果未知，请求编号 ${requestId} 已保留。请刷新任务来源按编号对账，不要换编号重发。`,
          `The result is unknown. Request ${requestId} was retained. Refresh the task source and reconcile by request ID. Do not resend with another ID.`,
        ));
        await onResultUnknown();
      }
    } finally {
      if (!controller.signal.aborted) setPending(null);
    }
  }

  function renderProjectCheck(check: TeambitionRollbackProjectCheck, source: 'leaving' | 'restored') {
    const reviewed = reviewedProjectIds.has(check.project_id);
    const alsoLeaving = source === 'restored' && preview?.leaving_project_ids.includes(check.project_id);
    return (
      <article
        className="tb-management-migration-check tb-management-rollback-check"
        data-project-id={check.project_id}
        data-project-role={source}
        key={`${source}-${check.project_id}`}
      >
        <div className="tb-management-migration-check-heading">
          <code>{check.project_id}</code>
          {check.project_id === preview?.deployment.default_project_id && source === 'restored' && (
            <strong>{w('恢复后默认项目', 'Restored default')}</strong>
          )}
          {alsoLeaving && <strong>{w('同时是来源项目', 'Also the source project')}</strong>}
        </div>
        <dl>
          <div><dt>{w('有效领取', 'Active claims')}</dt><dd data-state={check.active_claims.length > 0 ? 'blocked' : undefined}>{check.active_claims.length}</dd></div>
          <div><dt>{w('未决写入', 'Pending writes')}</dt><dd>{check.pending_writes.length}</dd></div>
          <div><dt>{w('历史会话', 'Historical sessions')}</dt><dd>{check.old_session_count}</dd></div>
        </dl>
        {check.active_claims.length > 0 && (
          <Alert type="error">
            <strong>{w('存在阻止恢复部署管理的有效领取，请先完成或释放。', 'Active claims block rollback. Complete or release them first.')}</strong>
            {check.active_claims.map((claim) => (
              <span key={claim.task_id}><code>{claim.task_id}</code>{claim.agent_id ? ` · ${claim.agent_id}` : ''}</span>
            ))}
          </Alert>
        )}
        {check.pending_writes.length > 0 && (
          <>
            <OperationList operations={check.pending_writes} zh={zh} />
            <p className="tb-management-migration-confirmations">
              {w('未决写入确认编号', 'Pending write confirmation ID')}
              <code>{[...new Set(check.pending_writes.map((write) => write.confirmation_id))].join(', ')}</code>
            </p>
          </>
        )}
        <Checkbox
          value={reviewed}
          disabled={pending !== null || !!unknownRequestId}
          onChange={() => setReviewedProjectIds((current) => {
            const next = new Set(current);
            if (next.has(check.project_id)) next.delete(check.project_id);
            else next.add(check.project_id);
            return next;
          })}
        >
          {source === 'leaving'
            ? w('已核对该来源项目的领取、未决写入和历史影响', 'I reviewed this source project’s claims, pending writes and history')
            : w('已核对该恢复项目的领取、未决写入和历史影响', 'I reviewed this restored project’s claims, pending writes and history')}
        </Checkbox>
      </article>
    );
  }

  const defaultChangeReason = (reason: TeambitionManagementRollbackPreview['default_status_changes'][number]['reason']) => {
    if (reason === 'deployment_default_changed') return w('部署默认项目已变化', 'Deployment default changed');
    if (reason === 'shared_mapping_changed') return w('共享映射已变化', 'Shared mapping changed');
    return w('目标项目已变化', 'Target project changed');
  };

  return (
    <Modal
      visible
      caption={w('恢复部署管理', 'Restore deployment management')}
      className="tb-management-migration-modal tb-management-rollback-modal"
      style={{
        position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
        width: 'min(780px, calc(100vw - 32px))', height: 'fit-content',
        maxHeight: 'calc(100vh - 32px)', overflow: 'visible',
      }}
      size="100%"
      onClose={onClose}
      disableEscape={pending !== null}
    >
      <Modal.Body ref={bodyRef}>
        <div className="tb-management-migration-content">
          <Alert type="warning">
            {w(
              '仅在明确确认后交接管理权。不会恢复已清除的个人授权，成员须按当前权限重新授权。取消或失败保留最近有效配置，历史任务、会话和审计仍可追溯。',
              'Management changes only after explicit confirmation. Cleared personal authorizations are never restored, and members authorize again under their current permissions. Cancelling or failure keeps the last valid configuration. Task, session and audit history remain available.',
            )}
          </Alert>
          {error && <Alert type="error">{error}</Alert>}
          {!preview && pending === 'preview' && <p role="status">{w('正在核对目标、版本和影响…', 'Reviewing the target, revisions and impact…')}</p>}
          {preview && (
            <>
              <section className="tb-management-migration-section">
                <h3>{w('来源与恢复目标', 'Source and restoration target')}</h3>
                <dl className="tb-management-rollback-target">
                  <div><dt>{w('当前页面状态', 'Current page state')}</dt><dd>{preview.page_state === 'active' ? w('仍关联页面项目', 'Page project active') : w('已解除，使用原生任务', 'Disconnected, using native tasks')}</dd></div>
                  <div><dt>{w('来源项目', 'Source project')}</dt><dd><code>{preview.page_project_id}</code></dd></div>
                  <div><dt>{w('恢复后默认项目', 'Restored default project')}</dt><dd><code>{preview.deployment.default_project_id ?? w('未设置', 'Not set')}</code></dd></div>
                  <div><dt>{w('部署组织', 'Deployment organization')}</dt><dd><code>{preview.deployment.organization_id}</code></dd></div>
                  <div><dt>{w('当前配置版本', 'Current configuration revision')}</dt><dd>{preview.configuration_revision}</dd></div>
                  <div><dt>{w('部署映射版本', 'Deployment mapping revision')}</dt><dd>{preview.deployment.status_mapping_revision}</dd></div>
                </dl>
                {!preview.page_project_in_deployment_scope && (
                  <Alert type="info">{w('来源项目不在恢复后的部署范围内，其历史保留，但不会随回滚重新生效。', 'The source project is outside the restored deployment scope. Its history remains, but the project does not become active again.')}</Alert>
                )}
              </section>

              {preview.page_state === 'disconnected' && (
                <section className="tb-management-migration-section tb-management-rollback-native">
                  <h3>{w('解除后新增的原生任务', 'Native tasks added after disconnect')}</h3>
                  <dl>
                    <div><dt>{w('有效原生领取', 'Active native claims')}</dt><dd data-state={nativeClaims.length > 0 ? 'blocked' : undefined}>{nativeClaims.length}</dd></div>
                    <div><dt>{w('未领取绑定', 'Unclaimed bindings')}</dt><dd>{preview.native_task_checks.unclaimed_bound_count}</dd></div>
                    <div><dt>{w('历史会话', 'Historical sessions')}</dt><dd>{preview.native_task_checks.session_count}</dd></div>
                  </dl>
                  {nativeClaims.length > 0 && (
                    <Alert type="error">
                      <strong>{w('新增原生领取阻止恢复部署管理，请先完成或释放。', 'New native claims block rollback. Complete or release them first.')}</strong>
                      {nativeClaims.map((claim) => (
                        <span key={claim.task_id}><code>{claim.task_id}</code>{` · ${claim.title} · ${t(`team.taskSource.stage.${claim.stage}`)}`}{claim.assignee_agent_id ? ` · ${claim.assignee_agent_id}` : ''}</span>
                      ))}
                    </Alert>
                  )}
                </section>
              )}

              <section className="tb-management-migration-section">
                <h3>{w('正在离开的来源项目', 'Source projects being left')}</h3>
                <div className="tb-management-migration-checks">
                  {leavingChecks.map((check) => renderProjectCheck(check, 'leaving'))}
                </div>
              </section>

              <section className="tb-management-migration-section">
                <h3>{w('恢复后生效的部署项目', 'Deployment projects restored')}</h3>
                <div className="tb-management-migration-checks">
                  {restoredChecks.map((check) => renderProjectCheck(check, 'restored'))}
                </div>
              </section>

              <section className="tb-management-migration-section">
                <h3>{w('默认状态变化', 'Default status changes')}</h3>
                {preview.default_status_changes.length === 0 ? (
                  <p className="tb-management-rollback-muted">{w('默认项目与状态映射没有需要重新确认的变化。', 'No default project or status mapping changes require confirmation.')}</p>
                ) : (
                  <div className="tb-management-rollback-defaults">
                    {preview.default_status_changes.map((item) => (
                      <div key={`${item.stage}-${item.previous_status_id}`}>
                        <strong>{t(`team.taskSource.stage.${item.stage}`)}</strong>
                        <code>{item.previous_status_id ?? w('未设置', 'Not set')}</code>
                        <span>→</span>
                        <code>{item.next_status_id ?? w('需重新设置', 'Reset required')}</code>
                        <small>{defaultChangeReason(item.reason)}</small>
                      </div>
                    ))}
                  </div>
                )}
                <p className="tb-management-rollback-muted">{w(`保留 ${preview.history.configuration_audit_count} 条配置审计，旧会话按原权限保留。`, `${preview.history.configuration_audit_count} configuration audit entries are retained. Old sessions remain available under their original permissions.`)}</p>
              </section>

              {pendingWrites.length > 0 && (
                <Form layout="vertical" className="tb-management-migration-reason">
                  <Form.Item label={w('未决写入确认原因', 'Pending write confirmation reason')} required>
                    <Input.TextArea
                      size="full"
                      aria-label={w('未决写入确认原因', 'Pending write confirmation reason')}
                      value={pendingWriteReason}
                      onChange={setPendingWriteReason}
                      disabled={pending !== null || !!unknownRequestId}
                      maxLength={500}
                      rows={3}
                      placeholder={w('说明已按请求编号完成对账，仍未知的写入为何可以保留并恢复部署管理', 'Explain the request-ID reconciliation and why still-unknown writes can remain while deployment management is restored')}
                    />
                  </Form.Item>
                </Form>
              )}

              <Checkbox
                value={finalAccepted}
                disabled={pending !== null || !!unknownRequestId || conflict}
                onChange={() => setFinalAccepted((value) => !value)}
              >
                {w('我明确确认恢复部署管理，并知悉个人授权不会恢复，继续工作前须重新选择任务或暂不绑定', 'I explicitly confirm restoration of deployment management. Personal authorizations are not restored, and I must select a current task or no task before continuing')}
              </Checkbox>
            </>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        {preview && hasClaims && <span className="tb-management-migration-disabled-reason">{w('仍有有效领取，暂不能恢复部署管理', 'Active claims still block rollback')}</span>}
        {preview && !hasClaims && !allProjectsReviewed && <span className="tb-management-migration-disabled-reason">{w('请逐项核对来源项目与恢复项目', 'Review every source and restored project')}</span>}
        <Button disabled={pending !== null} onClick={onClose}><X size={15} />{w('取消', 'Cancel')}</Button>
        {(conflict || unknownRequestId) && (
          <Button disabled={pending !== null} onClick={() => {
            if (unknownRequestId) {
              onClose();
              return;
            }
            void loadPreview();
          }}><RefreshCw size={15} />{unknownRequestId ? w('关闭并核对来源', 'Close and reconcile') : w('刷新并重新核对', 'Refresh and review again')}</Button>
        )}
        <Button className="tb-management-rollback-confirm" type="primary" disabled={!canCommit} loading={pending === 'commit'} onClick={() => void commit()}>
          {conflict ? <RefreshCw size={15} /> : conflict === false && pending === 'preview' ? <CheckCircle2 size={15} /> : <Check size={15} />}
          {w('确认恢复部署管理', 'Confirm deployment management restoration')}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}

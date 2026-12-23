import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Checkbox, Form, Input, Modal } from 'tea-component';
import { ArrowLeft, Check, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import { getErrorMessage } from '@/lib/error-message';
import type { TeambitionIssueStage } from '@/pages/WorkbenchPage/components/teambition-connection-api';
import {
  teambitionManagementMigrationApi,
  type TeambitionMigrationInvalidDefault,
  type TeambitionManagementMigrationPreview,
  type TeambitionManagementMigrationResult,
} from './teambition-management-migration-api';
import { OperationList } from './TeambitionChangeImpactDialog';
import './teambition-management-migration.css';

const ERROR_TEXT: Record<string, [string, string]> = {
  TB_MANAGEMENT_FORBIDDEN: ['只有有效团队所有者或管理员可以迁移，原部署配置保持不变。', 'Only an active team owner or administrator can migrate. The deployment configuration is unchanged.'],
  TB_DEPLOYMENT_SCOPE_CHANGED: ['部署项目范围已变化，请重新读取并核对，原配置保持不变。', 'The deployment scope changed. Review a fresh preview. The original configuration is unchanged.'],
  TB_MIGRATION_TARGET_INVALID: ['保留项目不在原允许范围内或已不可用，请重新选择。', 'The selected project is outside the original scope or unavailable. Select it again.'],
  TB_MIGRATION_REMOVED_PROJECTS_UNCONFIRMED: ['请逐个核对所有将移除的项目后再确认。', 'Review every removed project before confirming.'],
  TB_MIGRATION_CLAIMS_ACTIVE: ['将移除的项目仍有有效领取，请先完成或释放，确认不能绕过。', 'A removed project still has active claims. Complete or release them first. Confirmation cannot bypass this check.'],
  TB_MIGRATION_PENDING_WRITE_CONFIRMATION_REQUIRED: ['请核对全部未决写入，提供确认编号和原因后再提交。', 'Review every pending write and provide its confirmation IDs and a reason before submitting.'],
  TB_STATUS_MAPPING_CHANGED: ['共享映射已变化，旧草稿不能覆盖。请重新预览差异并确认。', 'The shared mapping changed. An old draft cannot overwrite it. Preview and confirm the differences again.'],
  TB_CONFIGURATION_WRITE_FAILED: ['保存失败，原部署配置和任务来源保持不变。', 'Saving failed. The deployment configuration and task source are unchanged.'],
  TB_CONFIGURATION_STORE_INVALID: ['配置存储不可用，原部署配置和任务来源保持不变。', 'The configuration store is unavailable. The deployment configuration and task source are unchanged.'],
};

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.rawMessage?.trim() ?? '' : '';
}

function invalidDefaultReason(item: TeambitionMigrationInvalidDefault, zh: boolean): string {
  if (item.reason === 'status_not_in_shared_mapping') {
    return zh ? '该状态不在现有共享映射中' : 'The status is absent from the active shared mapping';
  }
  if (item.reason === 'stage_changed') {
    return zh ? '该状态在现有共享映射中所属阶段已变化' : 'The status belongs to a different stage in the active shared mapping';
  }
  return zh ? '该默认值不再适用于现有共享映射' : 'The default no longer applies to the active shared mapping';
}

export default function TeambitionManagementMigrationDialog({
  teamId,
  projectIds,
  defaultProjectId,
  onClose,
  onSucceeded,
  onResultUnknown,
}: {
  teamId: string;
  projectIds: string[];
  defaultProjectId: string;
  onClose: () => void;
  onSucceeded: (result: TeambitionManagementMigrationResult) => void | Promise<void>;
  onResultUnknown: () => void | Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = (cn: string, en: string) => (zh ? cn : en);
  const [selectedProjectId, setSelectedProjectId] = useState(projectIds.length === 1 ? projectIds[0] : '');
  const [preview, setPreview] = useState<TeambitionManagementMigrationPreview | null>(null);
  const [pending, setPending] = useState<'preview' | 'commit' | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [unknownRequestId, setUnknownRequestId] = useState('');
  const [reviewedProjectIds, setReviewedProjectIds] = useState<Set<string>>(new Set());
  const [sharedMappingAccepted, setSharedMappingAccepted] = useState(false);
  const [pendingWriteReason, setPendingWriteReason] = useState('');
  const bodyRef = useRef<HTMLElement | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const lastSubmission = useRef<{ body: string; requestId: string } | null>(null);

  useEffect(() => () => activeRequest.current?.abort(), []);
  useEffect(() => {
    if (error || unknownRequestId) bodyRef.current?.scrollTo({ top: 0 });
  }, [error, unknownRequestId]);

  const stageName = (stage: TeambitionIssueStage | null | undefined) =>
    stage ? t(`team.taskSource.stage.${stage}`) : w('未映射', 'Unmapped');
  const checks = useMemo(() => new Map(
    preview?.project_checks.map((check) => [check.project_id, check]) ?? [],
  ), [preview]);
  const pendingWrites = useMemo(
    () => preview?.project_checks.flatMap((check) => check.pending_writes) ?? [],
    [preview],
  );
  const hasClaims = preview?.project_checks.some((check) => check.active_claims.length > 0) ?? false;
  const allRemovedProjectsReviewed = preview?.removed_project_ids.every(
    (projectId) => reviewedProjectIds.has(projectId),
  ) ?? false;
  const mappingAccepted = preview?.status_mapping.state !== 'published' || sharedMappingAccepted;
  const reasonReady = pendingWrites.length === 0 || pendingWriteReason.trim().length > 0;
  const canCommit = !!preview && !pending && !conflict && !unknownRequestId && !hasClaims &&
    allRemovedProjectsReviewed && mappingAccepted && reasonReady;

  async function loadPreview() {
    if (pending || !selectedProjectId || unknownRequestId) return;
    const controller = new AbortController();
    activeRequest.current?.abort();
    activeRequest.current = controller;
    setPending('preview');
    setError('');
    setConflict(false);
    try {
      const result = await teambitionManagementMigrationApi.preview(
        teamId,
        selectedProjectId,
        projectIds,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setPreview(result);
      setReviewedProjectIds(new Set());
      setSharedMappingAccepted(false);
      setPendingWriteReason('');
      lastSubmission.current = null;
    } catch (requestError) {
      if (!controller.signal.aborted) setError(getErrorMessage(requestError));
    } finally {
      if (!controller.signal.aborted) setPending(null);
    }
  }

  async function commit() {
    if (!preview || !canCommit) return;
    const confirmationIds = [...new Set(pendingWrites.map((write) => write.confirmation_id))];
    const input = {
      request_id: '',
      target_project_id: preview.target_project_id,
      expected_organization_id: preview.organization_id,
      expected_project_ids: preview.project_ids,
      confirmed_removed_project_ids: preview.removed_project_ids,
      expected_status_mapping_revision: preview.status_mapping.revision,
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
      const result = await teambitionManagementMigrationApi.commit(
        teamId,
        input,
        preview.removed_project_ids,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      await onSucceeded(result);
    } catch (requestError) {
      if (controller.signal.aborted) return;
      const code = errorCode(requestError);
      if (requestError instanceof ApiError) {
        const text = ERROR_TEXT[code];
        setError(text ? text[zh ? 0 : 1] : getErrorMessage(requestError));
        setConflict(['TB_DEPLOYMENT_SCOPE_CHANGED', 'TB_MIGRATION_TARGET_INVALID', 'TB_STATUS_MAPPING_CHANGED'].includes(code));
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

  function returnToSelection() {
    if (pending || unknownRequestId) return;
    setPreview(null);
    setError('');
    setConflict(false);
    lastSubmission.current = null;
  }

  const mappingRows = preview
    ? preview.status_mapping.state === 'published'
      ? preview.status_mapping.differences
      : Object.keys(preview.status_mapping.deployment_status_map).map((statusId) => ({
          status_id: statusId,
          deployment_stage: preview.status_mapping.deployment_status_map[statusId],
          shared_stage: preview.status_mapping.status_map[statusId] ?? null,
        }))
    : [];

  return (
    <Modal
      visible
      caption={preview ? w('核对迁移影响并确认', 'Review migration impact and confirm') : w('迁移到页面管理', 'Migrate to page management')}
      className="tb-management-migration-modal"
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
              '迁移只交接管理权并保留历史，不迁移或改写任务。取消或保存失败继续使用部署配置。',
              'Migration transfers management and preserves history without moving or rewriting tasks. Cancelling or a save failure keeps deployment management active.',
            )}
          </Alert>
          {error && <Alert type="error">{error}</Alert>}

          {!preview ? (
            <>
              <section className="tb-management-migration-section">
                <h3>{w('选择保留项目', 'Select the project to keep')}</h3>
                {projectIds.length === 0 ? (
                  <Alert type="error">{w('未读取到原允许项目列表，请刷新任务来源后重试。', 'The original project scope is unavailable. Refresh the task source and retry.')}</Alert>
                ) : (
                  <div className="tb-management-migration-projects" role="radiogroup" aria-label={w('原允许项目', 'Original allowed projects')}>
                    {projectIds.map((projectId) => {
                      const single = projectIds.length === 1;
                      return (
                        <label className="tb-management-migration-project" data-selected={selectedProjectId === projectId} key={projectId}>
                          <input
                            type="radio"
                            name="migration-target-project"
                            value={projectId}
                            checked={selectedProjectId === projectId}
                            disabled={pending !== null || single}
                            onChange={() => setSelectedProjectId(projectId)}
                          />
                          <span className="tb-management-migration-project-copy">
                            <code>{projectId}</code>
                            <span>
                              {single && <strong>{w('单项目沿用', 'Keep the only project')}</strong>}
                              {projectId === defaultProjectId && <strong>{w('原默认项目', 'Original default')}</strong>}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
                {projectIds.length > 1 && (
                  <p>{w('多项目不会自动选择。请从原允许范围中明确保留一项，其余项目将在下一步逐项核对。', 'No project is preselected. Choose one project from the original scope, then review every removed project in the next step.')}</p>
                )}
              </section>
            </>
          ) : (
            <>
              <section className="tb-management-migration-section tb-management-migration-target">
                <h3>{w('保留项目与组织', 'Project and organization')}</h3>
                <dl>
                  <div><dt>{w('保留项目', 'Selected project')}</dt><dd className="tb-management-migration-target-project"><strong>{preview.project.name}</strong><code>{preview.target_project_id}</code></dd></div>
                  <div><dt>{w('组织 ID', 'Organization ID')}</dt><dd><code>{preview.organization_id}</code></dd></div>
                  <div><dt>{w('原默认项目', 'Original default')}</dt><dd><code>{preview.default_project_id}</code></dd></div>
                </dl>
              </section>

              <section className="tb-management-migration-section">
                <h3>{w('将移除的项目', 'Projects to remove')}</h3>
                {preview.removed_project_ids.length === 0 ? (
                  <Alert type="info">{w('单项目直接沿用，没有需要移除的项目。', 'The only project is retained. No project will be removed.')}</Alert>
                ) : (
                  <div className="tb-management-migration-checks">
                    {preview.removed_project_ids.map((projectId) => {
                      const check = checks.get(projectId);
                      if (!check) return null;
                      const reviewed = reviewedProjectIds.has(projectId);
                      return (
                        <article className="tb-management-migration-check" data-project-id={projectId} key={projectId}>
                          <div className="tb-management-migration-check-heading">
                            <code>{projectId}</code>
                            {projectId === preview.default_project_id && <strong>{w('原默认项目', 'Original default')}</strong>}
                          </div>
                          <dl>
                            <div><dt>{w('有效领取', 'Active claims')}</dt><dd data-state={check.active_claims.length > 0 ? 'blocked' : undefined}>{check.active_claims.length}</dd></div>
                            <div><dt>{w('未决写入', 'Pending writes')}</dt><dd>{check.pending_writes.length}</dd></div>
                            <div><dt>{w('历史会话', 'Historical sessions')}</dt><dd>{check.old_session_count}</dd></div>
                          </dl>
                          {check.active_claims.length > 0 && (
                            <Alert type="error">
                              <strong>{w('存在阻止迁移的有效领取，请先完成或释放。', 'Active claims block migration. Complete or release them first.')}</strong>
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
                          <p>{w('旧会话保留追溯；继续工作前必须重新选择当前任务或暂不绑定。不会自动迁移或改写任务。', 'Old sessions remain available for traceability. Select a current task or no task before continuing. Tasks are never migrated or rewritten automatically.')}</p>
                          <Checkbox
                            value={reviewed}
                            disabled={pending !== null || !!unknownRequestId}
                            onChange={() => setReviewedProjectIds((current) => {
                              const next = new Set(current);
                              if (next.has(projectId)) next.delete(projectId);
                              else next.add(projectId);
                              return next;
                            })}
                          >
                            {w('已逐项核对该项目的领取、未决写入和历史会话影响', 'I reviewed this project’s claims, pending writes and historical sessions')}
                          </Checkbox>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="tb-management-migration-section">
                <div className="tb-management-migration-mapping-title">
                  <h3>{w('状态映射核对', 'Status mapping review')}</h3>
                  <span data-state={preview.status_mapping.state}>
                    {preview.status_mapping.state === 'published'
                      ? w(`共享版本 ${preview.status_mapping.revision}`, `Shared revision ${preview.status_mapping.revision}`)
                      : w('原映射仅作草稿', 'Original mapping becomes a draft')}
                  </span>
                </div>
                {preview.status_mapping.state === 'published' ? (
                  <Alert type="info">{w('迁移将采用现有共享映射，不覆盖共享规则或其他团队设置，也不要求额外的 TB 项目管理权限。', 'Migration adopts the existing shared mapping without overwriting shared rules or other teams’ settings. No additional Teambition project management permission is required.')}</Alert>
                ) : (
                  <Alert type="warning">{w('草稿不参与阶段、领取、依赖或回写判断。接入后可在共享状态映射中核对并发布；发布仍需团队与 TB 项目双重管理权限。若他队先发布，必须重看差异，旧草稿不得覆盖。', 'A draft does not drive stages, claims, dependencies or write-backs. After connecting, review and publish it in Shared status mapping. Publication still requires team and Teambition project management. If another team publishes first, review the differences again; the old draft cannot overwrite it.')}</Alert>
                )}
                <div className="_memory-status-mapping-list tb-management-migration-mapping" aria-label={w('迁移状态映射差异', 'Migration mapping differences')}>
                  <div className="_memory-status-mapping-list-header tb-management-migration-mapping-row" aria-hidden="true">
                    <span>{w('状态 ID', 'Status ID')}</span>
                    <span>{w('原部署阶段', 'Deployment stage')}</span>
                    <span>{preview.status_mapping.state === 'published' ? w('共享阶段', 'Shared stage') : w('草稿阶段（未生效）', 'Draft stage (inactive)')}</span>
                  </div>
                  {mappingRows.map((row) => (
                    <div className="_memory-status-mapping-row tb-management-migration-mapping-row" data-status-id={row.status_id} key={row.status_id}>
                      <div className="_memory-status-mapping-status"><code>{row.status_id}</code></div>
                      <span>{stageName(row.deployment_stage)}</span>
                      <strong>{preview.status_mapping.state === 'published' ? stageName(row.shared_stage) : stageName(row.deployment_stage)}</strong>
                    </div>
                  ))}
                  {mappingRows.length === 0 && <p className="_memory-status-mapping-empty">{w('原部署映射与共享映射一致，无阶段差异。', 'The deployment and shared mappings have no stage differences.')}</p>}
                </div>
                {preview.status_mapping.invalid_defaults.map((item) => (
                  <Alert type="warning" key={`${item.stage}-${item.status_id}`}>
                    {w(
                      `${stageName(item.stage)}默认状态 ${item.status_id} 已失效：${invalidDefaultReason(item, zh)}。迁移后请重新设置；其他合法默认值保留。`,
                      `The ${stageName(item.stage)} default ${item.status_id} is inactive. ${invalidDefaultReason(item, zh)}. Reset it after migration. Other valid defaults are retained.`,
                    )}
                  </Alert>
                ))}
                {preview.status_mapping.state === 'published' && (
                  <Checkbox
                    value={sharedMappingAccepted}
                    disabled={pending !== null || !!unknownRequestId}
                    onChange={() => setSharedMappingAccepted((value) => !value)}
                  >
                    {w('确认采用上述现有共享映射及差异，不覆盖共享映射', 'I confirm adoption of the existing shared mapping and its differences without overwriting it')}
                  </Checkbox>
                )}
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
                      placeholder={w('说明已按请求编号完成对账，仍未知的写入为何可以继续保留并迁移管理权', 'Explain the request-ID reconciliation and why still-unknown writes can remain while management migrates')}
                    />
                  </Form.Item>
                </Form>
              )}
            </>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        {preview && hasClaims && <span className="tb-management-migration-disabled-reason">{w('仍有有效领取，暂不能迁移', 'Active claims still block migration')}</span>}
        {preview && !hasClaims && !allRemovedProjectsReviewed && <span className="tb-management-migration-disabled-reason">{w('请逐个核对所有移除项目', 'Review every removed project')}</span>}
        <Button disabled={pending !== null} onClick={onClose}><X size={15} />{w('取消', 'Cancel')}</Button>
        {preview && (
          <Button disabled={pending !== null || !!unknownRequestId} onClick={returnToSelection}><ArrowLeft size={15} />{w('重新选择', 'Choose again')}</Button>
        )}
        {(conflict || unknownRequestId) && (
          <Button disabled={pending !== null} onClick={() => {
            if (unknownRequestId) {
              onClose();
              return;
            }
            const target = preview?.target_project_id;
            setPreview(null);
            setConflict(false);
            setError('');
            if (target) setSelectedProjectId(target);
          }}><RefreshCw size={15} />{unknownRequestId ? w('关闭并核对来源', 'Close and reconcile') : w('返回重新预览', 'Return to preview')}</Button>
        )}
        {!preview ? (
          <Button type="primary" disabled={!selectedProjectId || projectIds.length === 0 || pending !== null} loading={pending === 'preview'} onClick={() => void loadPreview()}>
            <CheckCircle2 size={15} />{w('核对迁移影响', 'Review migration impact')}
          </Button>
        ) : (
          <Button className="tb-management-migration-confirm" type="primary" disabled={!canCommit} loading={pending === 'commit'} onClick={() => void commit()}>
            <Check size={15} />{w('确认迁移到页面管理', 'Confirm migration to page management')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}

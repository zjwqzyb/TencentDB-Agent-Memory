import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Checkbox, Input, Modal, Select } from 'tea-component';
import { Check, FileSearch, RefreshCw, X } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import { getErrorMessage } from '@/lib/error-message';
import {
  ambiguousProjectIds,
  teambitionChangeImpactApi,
  type TeambitionChangeProjectResult,
  type TeambitionChangeConfirmation,
  type TeambitionChangeTargetPreview,
  type TeambitionDisconnectResult,
  type TeambitionChangeOperation,
  type TeambitionChangePreview,
} from './teambition-change-impact-api';
import './teambition-change-impact.css';

type PendingAction = 'preview' | 'confirm' | 'disconnect' | 'apply' | null;

const ERROR_TEXT: Record<string, [string, string]> = {
  TB_MANAGEMENT_FORBIDDEN: [
    '只有有效团队所有者或管理员可以预览关联变更。',
    'Only an active team owner or administrator can preview a change.',
  ],
  TB_NOT_CONNECTED: [
    '本人 Teambition 授权不可用，请重新授权后再预览。',
    'Your Teambition authorization is unavailable. Authorize again before previewing.',
  ],
  TB_NOT_CONFIGURED: [
    '当前团队没有可预览的有效 Teambition 项目。',
    'This team has no effective Teambition project to preview.',
  ],
  TB_CHANGE_PROJECT_OUT_OF_SCOPE: [
    '所选项目不在本团队允许范围内，请重新选择。',
    'The selected project is outside this team scope. Select another project.',
  ],
  TB_CHANGE_STATE_CHANGED: [
    '项目版本、领取或在途状态已变化，本次预览已过期，请重新预览。',
    'The project, claims or pending operations changed. Refresh the expired preview.',
  ],
  TB_CHANGE_CLAIMS_ACTIVE: [
    '本团队仍有有效领取，确认已被拒绝。请重新预览并完成或释放领取。',
    'This team still has active claims. Confirmation was rejected. Refresh and complete or release them.',
  ],
  TB_CHANGE_REASON_REQUIRED: [
    '仍有结果未知的写入，请填写原因并明确确认。',
    'Some writes remain unknown. Enter a reason and explicitly acknowledge them.',
  ],
  INVALID_REASON: [
    '原因不能为空，且不能超过 500 个字符。',
    'The reason cannot be empty or exceed 500 characters.',
  ],
  TB_COLLABORATION_STORE_INVALID: [
    '任务关联数据暂时无法安全读取，请稍后重试。',
    'Task associations cannot be read safely. Try again later.',
  ],
  TB_CHANGE_CONFIRMATION_STORE_INVALID: [
    '确认记录未能保存，任务来源保持不变。',
    'The confirmation record was not saved. The task source remains unchanged.',
  ],
  TB_REQUEST_ID_REUSED: [
    '确认请求编号已被其他内容使用，请重新预览后再确认。',
    'The confirmation request ID was reused with different content. Refresh before confirming.',
  ],
  TB_UPSTREAM_ERROR: [
    'Teambition 回读失败，未确认的任务来源和写入结果均保持不变。',
    'Teambition read-back failed. The task source and unresolved write states remain unchanged.',
  ],
  TB_CONFIGURATION_CHANGED: [
    '配置版本已变化，请重新预览后再确认。',
    'The configuration revision changed. Refresh the preview before confirming.',
  ],
  TB_CONFIGURATION_WRITE_FAILED: [
    '保存失败，原任务来源保持不变。',
    'Saving failed. The original task source remains active.',
  ],
  TB_CHANGE_PROJECT_CHANGED: [
    '项目状态已变化，请重新预检目标并预览影响。',
    'The project changed. Verify the target and preview the impact again.',
  ],
  TB_CHANGE_AUTHORIZATION_REQUIRED: [
    '授权已失效，请重新预检目标，原任务来源保持不变。',
    'Authorization expired. Verify the target again. The original task source remains active.',
  ],
};

function errorCode(error: unknown): string {
  return error instanceof ApiError ? (error.rawMessage?.trim() ?? '') : '';
}

function errorText(error: unknown, zh: boolean): string {
  const text = ERROR_TEXT[errorCode(error)];
  return text ? text[zh ? 0 : 1] : getErrorMessage(error);
}

function operationStateText(operation: TeambitionChangeOperation, zh: boolean): string {
  const states: Record<TeambitionChangeOperation['state'], [string, string]> = {
    pending: ['待回读', 'Pending read-back'],
    indeterminate: ['结果未知', 'Outcome unknown'],
    applied: ['回读已核实应用', 'Verified as applied'],
    failed: ['回读已核实失败', 'Verified as failed'],
  };
  return states[operation.state][zh ? 0 : 1];
}

function reconciliationText(operation: TeambitionChangeOperation, zh: boolean): string {
  const states: Record<TeambitionChangeOperation['reconciliation']['state'], [string, string]> = {
    verified: ['已核实', 'Verified'],
    unknown: ['仍未知', 'Still unknown'],
    not_attempted: ['未回读', 'Not reconciled'],
  };
  const reasons: Record<string, [string, string]> = {
    still_pending: ['原请求仍未完成', 'The original request is still pending'],
    still_indeterminate: ['原请求结果仍无法确定', 'The original request outcome remains unknown'],
    owner_authorization_required: [
      '属于其他成员，须由本人授权对账',
      'Owned by another member and requires their authorization',
    ],
    target_missing: ['无法解析原目标，按未知保留', 'The original target cannot be resolved'],
    agent_not_authorized: [
      '当前账号无权使用该 Agent 对账',
      'The current account cannot reconcile through this Agent',
    ],
    reconciliation_failed: ['回读未完成', 'Read-back did not complete'],
    definite_failure: ['已核实为明确失败', 'Verified as a definite failure'],
    receipt_missing: ['原请求记录缺失', 'The original receipt is missing'],
  };
  const reason = operation.reconciliation.reason;
  const translated = reason ? reasons[reason] : undefined;
  return translated
    ? translated[zh ? 0 : 1]
    : reason ?? states[operation.reconciliation.state][zh ? 0 : 1];
}

function displayTime(value: string, zh: boolean): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(zh ? 'zh-CN' : 'en-US');
}

function operationLabel(operation: string, zh: boolean): string {
  const labels: Record<string, [string, string]> = {
    prepare: ['登记工作项', 'Prepare work item'],
    create: ['创建任务', 'Create task'],
    update: ['修改任务', 'Update task'],
    comment: ['发表评论', 'Comment'],
    dependency: ['添加前置依赖', 'Add dependency'],
    claim: ['领取任务', 'Claim task'],
    release: ['释放领取', 'Release claim'],
    complete: ['Agent 验收', 'Agent acceptance'],
  };
  const label = labels[operation];
  return label ? label[zh ? 0 : 1] : zh ? '其他操作' : 'Other operation';
}

export function OperationList({
  operations,
  zh,
}: {
  operations: TeambitionChangeOperation[];
  zh: boolean;
}) {
  const w = (cn: string, en: string) => (zh ? cn : en);
  return (
    <ul className="tb-change-impact-records">
      {operations.map((operation) => (
        <li key={operation.request_id}>
          <div className="tb-change-impact-record-heading">
            <strong>{operationLabel(operation.operation, zh)}</strong>
            <span data-state={operation.state}>{operationStateText(operation, zh)}</span>
          </div>
          <dl>
            <div>
              <dt>{w('原请求编号', 'Original request ID')}</dt>
              <dd>
                <code>{operation.request_id}</code>
              </dd>
            </div>
            <div>
              <dt>{w('原任务 ID', 'Original task ID')}</dt>
              <dd>
                <code>{operation.task_id ?? w('无法解析', 'Unresolved')}</code>
              </dd>
            </div>
            <div>
              <dt>{w('所属成员 / Agent', 'Owner / Agent')}</dt>
              <dd>
                <code>
                  {operation.user_id} · {operation.agent_id}
                </code>
              </dd>
            </div>
            <div>
              <dt>{w('最近更新时间', 'Last updated')}</dt>
              <dd>{displayTime(operation.updated_at, zh)}</dd>
            </div>
          </dl>
          <p className="tb-change-impact-reconciliation">
            {w('核对结果', 'Reconciliation')}: {reconciliationText(operation, zh)}
          </p>
        </li>
      ))}
    </ul>
  );
}

export default function TeambitionChangeImpactDialog({
  teamId,
  onClose,
  disconnect,
  change,
}: {
  teamId: string;
  onClose: () => void;
  disconnect?: {
    expectedRevision: number;
    onSucceeded: (result: TeambitionDisconnectResult) => Promise<void>;
    onResultUnknown: () => Promise<void>;
  };
  change?: {
    expectedRevision: number;
    target: TeambitionChangeTargetPreview;
    candidateId?: string;
    candidateVersion?: number;
    onSucceeded: (result: TeambitionChangeProjectResult) => Promise<void>;
    onResultUnknown: () => Promise<void>;
    onTargetInvalidated: () => Promise<void>;
  };
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
  const [preview, setPreview] = useState<TeambitionChangePreview | null>(null);
  const [projectOptions, setProjectOptions] = useState<string[]>([]);
  const [selectedProject, setSelectedProject] = useState('');
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmation, setConfirmation] = useState<TeambitionChangeConfirmation | null>(null);
  const [actionAcknowledged, setActionAcknowledged] = useState(false);
  const [actionResultUnknown, setActionResultUnknown] = useState(false);
  const bodyRef = useRef<HTMLElement | null>(null);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const confirmationRequestId = useRef<string | null>(null);
  const disconnectRequestId = useRef<string | null>(null);
  const changeRequestId = useRef<string | null>(null);

  const loadPreview = useCallback(
    async (projectId?: string) => {
      const sequence = ++requestSequence.current;
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      setPending('preview');
      setError('');
      setPreview(null);
      setConfirmation(null);
      setAcknowledged(false);
      setReason('');
      confirmationRequestId.current = null;
      disconnectRequestId.current = null;
      changeRequestId.current = null;
      setActionAcknowledged(false);
      setActionResultUnknown(false);
      try {
        const result = await teambitionChangeImpactApi.preview(
          teamId,
          projectId,
          controller.signal,
        );
        if (sequence !== requestSequence.current || controller.signal.aborted) return;
        setPreview(result);
        setProjectOptions(result.allowed_project_ids);
        setSelectedProject(result.project.id);
      } catch (requestError) {
        if (sequence !== requestSequence.current || controller.signal.aborted) return;
        const projectIds = ambiguousProjectIds(requestError);
        if (projectIds) {
          setProjectOptions(projectIds);
          setSelectedProject('');
          setError('');
        } else {
          setError(errorText(requestError, zh));
        }
      } finally {
        if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
      }
    },
    [teamId, zh],
  );

  useEffect(() => {
    void loadPreview();
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [loadPreview]);

  useEffect(() => {
    if (error || confirmation) bodyRef.current?.scrollTo({ top: 0 });
  }, [error, confirmation]);

  function selectProject(projectId: string) {
    if (pending || projectId === selectedProject) return;
    setSelectedProject(projectId);
    setPreview(null);
    setConfirmation(null);
    setReason('');
    setAcknowledged(false);
    setError('');
    confirmationRequestId.current = null;
    disconnectRequestId.current = null;
    changeRequestId.current = null;
    setActionAcknowledged(false);
    setActionResultUnknown(false);
  }

  async function confirmPreview() {
    if (
      pending ||
      !preview ||
      !preview.confirmation.allowed ||
      confirmation ||
      (preview.confirmation.reason_required && (!reason.trim() || !acknowledged))
    )
      return;
    const current = preview;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const requestId = confirmationRequestId.current ?? crypto.randomUUID();
    confirmationRequestId.current = requestId;
    setPending('confirm');
    setError('');
    try {
      const result = await teambitionChangeImpactApi.confirm(
        teamId,
        {
          projectId: current.project.id,
          confirmationId: current.confirmation.id,
          ...(current.confirmation.reason_required ? { reason: reason.trim() } : {}),
          requestId,
        },
        controller.signal,
      );
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setConfirmation(result);
      }
    } catch (requestError) {
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      setError(errorText(requestError, zh));
      if (
        ['TB_CHANGE_STATE_CHANGED', 'TB_CHANGE_CLAIMS_ACTIVE'].includes(errorCode(requestError))
      ) {
        setPreview(null);
        setAcknowledged(false);
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function disconnectProject() {
    if (
      !disconnect ||
      pending ||
      !preview ||
      !confirmation ||
      actionResultUnknown ||
      confirmation.confirmation_id !== preview.confirmation.id ||
      preview.claims.blocking ||
      !actionAcknowledged
    ) {
      return;
    }
    const currentPreview = preview;
    const currentConfirmation = confirmation;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const requestId = disconnectRequestId.current ?? crypto.randomUUID();
    disconnectRequestId.current = requestId;
    setPending('disconnect');
    setError('');
    try {
      const result = await teambitionChangeImpactApi.disconnect(
        teamId,
        {
          projectId: currentPreview.project.id,
          confirmationId: currentConfirmation.confirmation_id,
          expectedRevision: disconnect.expectedRevision,
          ...(currentConfirmation.reason ? { reason: currentConfirmation.reason } : {}),
          requestId,
        },
        controller.signal,
      );
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      await disconnect.onSucceeded(result);
      onClose();
    } catch (requestError) {
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      const resultUnknown = !(requestError instanceof ApiError);
      setActionResultUnknown(resultUnknown);
      setError(
        resultUnknown
          ? w(
              `提交结果未知，请求编号 ${requestId} 已保留，禁止重发。请重新读取任务来源并按该编号对账。`,
              `The submit outcome is unknown. Request ${requestId} was retained and must not be resent. Refresh the task source and reconcile using this request ID.`,
            )
          : errorText(requestError, zh),
      );
      if (resultUnknown) {
        setActionAcknowledged(false);
        await disconnect.onResultUnknown();
      } else if (
        [
          'TB_CHANGE_STATE_CHANGED',
          'TB_CHANGE_CLAIMS_ACTIVE',
          'TB_CONFIGURATION_CHANGED',
          'TB_CHANGE_PROJECT_CHANGED',
        ].includes(errorCode(requestError))
      ) {
        setPreview(null);
        setConfirmation(null);
        setAcknowledged(false);
        setActionAcknowledged(false);
        confirmationRequestId.current = null;
        disconnectRequestId.current = null;
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  async function applyProject() {
    if (
      !change || pending || !preview || !confirmation || actionResultUnknown ||
      confirmation.confirmation_id !== preview.confirmation.id || preview.claims.blocking ||
      !actionAcknowledged || preview.project.id !== change.target.current_project.id
    ) return;
    const currentPreview = preview;
    const currentConfirmation = confirmation;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const requestId = changeRequestId.current ?? crypto.randomUUID();
    changeRequestId.current = requestId;
    setPending('apply');
    setError('');
    try {
      const result = await teambitionChangeImpactApi.apply(teamId, {
        projectId: currentPreview.project.id,
        target: change.target,
        confirmationId: currentConfirmation.confirmation_id,
        expectedRevision: change.expectedRevision,
        candidateId: change.candidateId,
        candidateVersion: change.candidateVersion,
        ...(currentConfirmation.reason ? { reason: currentConfirmation.reason } : {}),
        requestId,
      }, controller.signal);
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      await change.onSucceeded(result);
      onClose();
    } catch (requestError) {
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      const resultUnknown = !(requestError instanceof ApiError);
      setActionResultUnknown(resultUnknown);
      setError(resultUnknown
        ? w(
            `更换提交结果未知，请求编号 ${requestId} 已保留，禁止重发或转投新项目。请重新读取任务来源并按该编号对账。`,
            `The change outcome is unknown. Request ${requestId} was retained. Do not resend or redirect it. Refresh the task source and reconcile using this request ID.`,
          )
        : errorText(requestError, zh));
      if (resultUnknown) {
        setActionAcknowledged(false);
        await change.onResultUnknown();
      } else if (['TB_CHANGE_PROJECT_CHANGED', 'TB_CHANGE_AUTHORIZATION_REQUIRED'].includes(errorCode(requestError))) {
        await change.onTargetInvalidated();
        onClose();
      } else if (['TB_CHANGE_STATE_CHANGED', 'TB_CHANGE_CLAIMS_ACTIVE', 'TB_CONFIGURATION_CHANGED'].includes(errorCode(requestError))) {
        setPreview(null);
        setConfirmation(null);
        setAcknowledged(false);
        setActionAcknowledged(false);
        confirmationRequestId.current = null;
        changeRequestId.current = null;
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  const busy = pending !== null;
  const blocked = preview?.claims.blocking ?? false;
  const reasonRequired = preview?.confirmation.reason_required ?? false;
  const linkCount = preview?.tasks.items.reduce((total, task) => total + task.links.length, 0) ?? 0;
  const sessionCount =
    preview?.tasks.items.reduce((total, task) => total + task.sessions.length, 0) ?? 0;
  const canConfirm =
    !!preview &&
    !blocked &&
    !busy &&
    !confirmation &&
    (!reasonRequired || (!!reason.trim() && acknowledged));

  return (
    <Modal
      visible
      caption={disconnect
        ? w('解除 Teambition 关联', 'Disconnect Teambition')
        : change
          ? w('确认更换 Teambition 项目', 'Confirm Teambition project change')
          : w('预览变更影响', 'Preview change impact')}
      className="tb-change-impact-modal"
      style={{
        position: 'fixed',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        width: 'min(880px, calc(100vw - 32px))',
        height: 'fit-content',
        maxHeight: 'calc(100vh - 32px)',
        overflow: 'visible',
      }}
      size="100%"
      onClose={() => {
        if (!busy) onClose();
      }}
      disableEscape={busy}
    >
      <Modal.Body ref={bodyRef}>
        <div className="tb-change-impact-content">
          {!confirmation && (
            <Alert type="info">
              {disconnect || change
                ? w(
                    '先预览并核对将离开的项目。预览和未知写入确认都不会改变任务来源，最后还需单独确认团队变更。',
                    'Preview and reconcile the project being left first. Neither the preview nor unknown-write acknowledgement changes the task source. A separate final team-change confirmation is required.',
                  )
                : w(
                    '此预览只读取并核对将离开的项目，不改变任务来源。确认也只保存核对记录，不执行更换或解除关联。',
                    'This preview only reads and reconciles the project being left. Confirmation saves an acknowledgement without changing or disconnecting the task source.',
                  )}
            </Alert>
          )}
          {disconnect && preview && (
            <Alert type="warning">
              {w(
                `团队级解除：${preview.project.id} → Memhub 原生任务。成功后清除本实例本团队全部成员的个人授权，重新接入同一项目也须分别授权。历史任务、会话和记忆保留，继续工作前须重新选择任务或暂不绑定。`,
                `Team-level disconnect: ${preview.project.id} → Memhub native tasks. Success removes every member's personal authorization for this team on this instance. Reconnecting requires separate authorization, even to the same project. Historical tasks, sessions and memories remain. Select a current task or no task before continuing.`,
              )}
            </Alert>
          )}
          {change && preview && (
            <Alert type="warning">
              {w(
                `团队级更换：${preview.project.id} → ${change.target.target_project.name}（${change.target.target_project.id}，组织 ${change.target.target_project.organization_id}）。目标已于 ${displayTime(change.target.target_verified_at, zh)} 通过只读预检，提交时服务端还会复核。历史会话保留，继续工作前须重新选择任务或暂不绑定。`,
                `Team-level change: ${preview.project.id} → ${change.target.target_project.name} (${change.target.target_project.id}, organization ${change.target.target_project.organization_id}). The target passed read-only verification at ${displayTime(change.target.target_verified_at, zh)} and is checked again at submit. Historical sessions remain. Select a current task or no task before continuing.`,
              )}
            </Alert>
          )}
          {error && <Alert type="error">{error}</Alert>}
          {confirmation && (
            <Alert type="success">
              {confirmation.pending_operations.length > 0
                ? w(
                    `已记录确认，任务来源未变更；仅 ${confirmation.pending_operations.length} 条指定原请求仍未知。`,
                    `Acknowledgement recorded. The task source is unchanged; only the ${confirmation.pending_operations.length} specified original request(s) remain unknown.`,
                  )
                : w(
                    '已记录确认，任务来源未变更。',
                    'Acknowledgement recorded. The task source is unchanged.',
                  )}
            </Alert>
          )}

          <section className="tb-change-impact-project" aria-label={w('预览范围', 'Preview scope')}>
            <dl>
              <div>
                <dt>{w('当前团队', 'Current team')}</dt>
                <dd>
                  <code>{teamId}</code>
                </dd>
              </div>
              <div>
                <dt>{w('将离开的项目', 'Project being left')}</dt>
                <dd>
                  <code>
                    {preview?.project.id || selectedProject || w('待选择', 'Select a project')}
                  </code>
                </dd>
              </div>
              {preview && (
                <div>
                  <dt>{w('组织 ID', 'Organization ID')}</dt>
                  <dd>
                    <code>{preview.project.organization_id}</code>
                  </dd>
                </div>
              )}
            </dl>
            {projectOptions.length > 1 && (
              <div className="tb-change-impact-project-picker">
                <label>
                  {w('选择将离开的项目（必选）', 'Select the project being left (required)')}
                </label>
                <Select
                  type="native"
                  size="full"
                  aria-label={w('选择将离开的项目', 'Select the project being left')}
                  value={preview?.project.id ?? selectedProject}
                  options={[
                    {
                      value: '',
                      text: w(
                        '请选择项目，不使用默认项目代替',
                        'Select a project; no default is assumed',
                      ),
                    },
                    ...projectOptions.map((projectId) => ({
                      value: projectId,
                      text: projectId,
                    })),
                  ]}
                  disabled={busy}
                  onChange={selectProject}
                />
                {!preview && (
                  <Button
                    type="primary"
                    disabled={busy || !selectedProject}
                    loading={pending === 'preview'}
                    onClick={() => void loadPreview(selectedProject)}
                  >
                    <FileSearch size={15} />
                    {w('预览所选项目', 'Preview selected project')}
                  </Button>
                )}
              </div>
            )}
          </section>

          {pending === 'preview' && (
            <p role="status" className="tb-change-impact-muted">
              {w(
                '正在读取影响并沿用原请求编号回读对账…',
                'Reading impact and reconciling with original request IDs…',
              )}
            </p>
          )}
          {!preview && !busy && !error && projectOptions.length === 0 && (
            <p className="tb-change-impact-muted">
              {w('暂无可预览项目。', 'No project is available to preview.')}
            </p>
          )}
          {!preview && error && !busy && projectOptions.length <= 1 && (
            <Button disabled={busy} onClick={() => void loadPreview(selectedProject || undefined)}>
              <RefreshCw size={15} />
              {w('重新预览', 'Refresh preview')}
            </Button>
          )}

          {preview && (
            <>
              <dl className="tb-change-impact-summary">
                <div>
                  <dt>{w('受影响任务', 'Affected tasks')}</dt>
                  <dd>{preview.tasks.total}</dd>
                </div>
                <div>
                  <dt>{w('本团队有效领取', 'Active claims in this team')}</dt>
                  <dd>{preview.claims.items.length}</dd>
                </div>
                <div>
                  <dt>{w('历史关联', 'Historical links')}</dt>
                  <dd>{linkCount}</dd>
                </div>
                <div>
                  <dt>{w('受影响会话', 'Affected sessions')}</dt>
                  <dd>{sessionCount}</dd>
                </div>
                <div>
                  <dt>{w('仍未知的在途操作', 'Still-unknown operations')}</dt>
                  <dd>{preview.pending_operations.total}</dd>
                </div>
                <div>
                  <dt>{w('已完成核对', 'Reconciled operations')}</dt>
                  <dd>{preview.reconciled_operations.total}</dd>
                </div>
              </dl>

              <section
                className="tb-change-impact-section"
                aria-labelledby="tb-change-claims-title"
              >
                <h3 id="tb-change-claims-title">{w('领取检查', 'Claim check')}</h3>
                {blocked ? (
                  <>
                    <Alert type="error">
                      {w(
                        `本团队有 ${preview.claims.items.length} 项有效领取，必须先完成或释放。管理员确认不能绕过。`,
                        `This team has ${preview.claims.items.length} active claim(s). Complete or release them first. Administrator confirmation cannot bypass them.`,
                      )}
                    </Alert>
                    <ul className="tb-change-impact-records">
                      {preview.claims.items.map((claim) => (
                        <li key={`${claim.task_id}-${claim.agent_id}`}>
                          <div className="tb-change-impact-record-heading">
                            <strong>{claim.external_id}</strong>
                            <span>{w('阻止离开', 'Blocks leaving')}</span>
                          </div>
                          <p>
                            <code>{claim.task_id}</code>
                          </p>
                          <p>
                            {w('领取成员 / Agent', 'Claimant / Agent')}:{' '}
                            <code>
                              {claim.user_id} · {claim.agent_id}
                            </code>
                          </p>
                          <p>
                            {w('领取时间', 'Claimed at')}: {displayTime(claim.claimed_at, zh)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <Alert type="info">
                    {w(
                      '本团队没有阻止离开的有效领取。',
                      'This team has no active claims blocking the change.',
                    )}
                  </Alert>
                )}
                <p className="tb-change-impact-other-teams">
                  {w(
                    `其他团队有效领取 ${preview.claims.other_team_active_count} 项，仅展示数量，不阻止离开。`,
                    `${preview.claims.other_team_active_count} active claim(s) in other teams. Count only; these do not block leaving.`,
                  )}
                </p>
              </section>

              <section className="tb-change-impact-section" aria-labelledby="tb-change-tasks-title">
                <h3 id="tb-change-tasks-title">
                  {w('受影响任务、历史关联与会话', 'Affected tasks, historical links and sessions')}
                </h3>
                {preview.tasks.items.length > 0 ? (
                  <ul className="tb-change-impact-records tb-change-impact-tasks">
                    {preview.tasks.items.map((task) => (
                      <li key={task.task_id}>
                        <div className="tb-change-impact-record-heading">
                          <strong>{task.external_id}</strong>
                          <span>
                            {w(
                              `历史关联 ${task.links.length} · 会话 ${task.sessions.length}`,
                              `${task.links.length} link(s) · ${task.sessions.length} session(s)`,
                            )}
                          </span>
                        </div>
                        <p>
                          <code>{task.task_id}</code>
                        </p>
                        {task.legacy_task_ids.length > 0 && (
                          <p>
                            {w('历史任务 ID', 'Legacy task IDs')}:{' '}
                            <code>{task.legacy_task_ids.join(' · ')}</code>
                          </p>
                        )}
                        {task.links.length > 0 && (
                          <div className="tb-change-impact-nested">
                            <h4>{w('历史关联', 'Historical links')}</h4>
                            <ul>
                              {task.links.map((link) => (
                                <li key={`${link.user_id}-${link.agent_id}-${link.bound_at}`}>
                                  <code>
                                    {link.user_id} · {link.agent_id}
                                  </code>
                                  <span>{displayTime(link.bound_at, zh)}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {task.sessions.length > 0 && (
                          <div className="tb-change-impact-nested">
                            <h4>{w('受影响会话', 'Affected sessions')}</h4>
                            <ul>
                              {task.sessions.map((session) => (
                                <li key={session.session_id}>
                                  <code>{session.session_id}</code>
                                  <span>
                                    {session.user_id} · {session.agent_id}
                                  </span>
                                  <span>
                                    {w('最近使用', 'Last seen')}:{' '}
                                    {displayTime(session.last_seen_at, zh)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>
                    {w(
                      '该项目没有本团队受影响任务、历史关联或会话。',
                      'This project has no affected tasks, historical links or sessions for this team.',
                    )}
                  </p>
                )}
              </section>

              <section
                className="tb-change-impact-section"
                aria-labelledby="tb-change-pending-title"
              >
                <h3 id="tb-change-pending-title">
                  {w(
                    '在途操作与原请求对账',
                    'Pending operations and original-request reconciliation',
                  )}
                </h3>
                {preview.pending_operations.items.length > 0 ? (
                  <>
                    <Alert type="warning">
                      {w(
                        '以下写入仍未知。系统沿用原请求编号回读，未发起新写入。填写原因并明确确认也只保存记录，不代表原写入成功。',
                        'These writes remain unknown. Read-back uses their original request IDs without new writes. A reason and acknowledgement only save a record; they do not imply success.',
                      )}
                    </Alert>
                    <OperationList operations={preview.pending_operations.items} zh={zh} />
                  </>
                ) : (
                  <p>
                    {w('没有仍需确认的在途写入。', 'No pending writes require acknowledgement.')}
                  </p>
                )}
              </section>

              {preview.reconciled_operations.items.length > 0 && (
                <section
                  className="tb-change-impact-section"
                  aria-labelledby="tb-change-reconciled-title"
                >
                  <h3 id="tb-change-reconciled-title">
                    {w('本次已核对的操作', 'Operations reconciled in this preview')}
                  </h3>
                  <OperationList operations={preview.reconciled_operations.items} zh={zh} />
                </section>
              )}

              <section
                className="tb-change-impact-section tb-change-impact-confirmation"
                aria-labelledby="tb-change-confirmation-title"
              >
                <h3 id="tb-change-confirmation-title">
                  {w('二次确认依据', 'Second-confirmation basis')}
                </h3>
                <p>
                  {w(
                    `预览时间 ${displayTime(preview.confirmation.issued_at, zh)}。项目、版本、领取或在途状态变化后，本次确认依据失效，必须重新预览。`,
                    `Previewed at ${displayTime(preview.confirmation.issued_at, zh)}. Changes to the project, revision, claims or pending operations invalidate this basis. Preview again before confirming.`,
                  )}
                </p>
                {reasonRequired && !confirmation && (
                  <div className="tb-change-impact-reason">
                    <div className="tb-change-impact-unknown-scope">
                      <strong>
                        {w(
                          `本次仅确认以下 ${preview.pending_operations.total} 条仍未知的原请求`,
                          `Only the following ${preview.pending_operations.total} still-unknown original request(s) are acknowledged`,
                        )}
                      </strong>
                      <p>
                        {w(
                          '已核实应用或失败的记录不在确认范围内。',
                          'Records verified as applied or failed are excluded.',
                        )}
                      </p>
                      <ul>
                        {preview.pending_operations.items.map((operation) => (
                          <li key={operation.request_id}>
                            <code>{operation.request_id}</code>
                            <span>{operationLabel(operation.operation, zh)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <label htmlFor="tb-change-impact-reason">
                      {w(
                        '仍继续变更的原因（必填）',
                        'Reason for continuing despite unknown writes (required)',
                      )}
                    </label>
                    <Input.TextArea
                      id="tb-change-impact-reason"
                      size="full"
                      rows={3}
                      value={reason}
                      disabled={busy || blocked}
                      maxLength={500}
                      placeholder={w(
                        '说明回读仍未知仍要继续的业务原因',
                        'Explain why the change should continue while read-back remains unknown',
                      )}
                      onChange={setReason}
                    />
                    <span>{reason.length}/500</span>
                    <Checkbox
                      value={acknowledged}
                      disabled={busy || blocked}
                      onChange={(checked) => setAcknowledged(checked)}
                    >
                      {w(
                        `我确认仅上述列出的 ${preview.pending_operations.total} 条原请求结果仍未知；不包含任何已核实项，不代表写入成功或任务来源已变更。`,
                        `I confirm that only the ${preview.pending_operations.total} original request(s) listed above remain unknown. No reconciled item is included, and this implies neither write success nor a task-source change.`,
                      )}
                    </Checkbox>
                  </div>
                )}
                {confirmation && (
                  <>
                    <dl className="tb-change-impact-confirmation-result">
                      <div>
                        <dt>{w('确认请求编号', 'Confirmation request ID')}</dt>
                        <dd><code>{confirmation.request_id}</code></dd>
                      </div>
                      <div>
                        <dt>{w('原目标项目', 'Original target project')}</dt>
                        <dd><code>{confirmation.project_id}</code></dd>
                      </div>
                      <div>
                        <dt>{w('确认时间', 'Confirmed at')}</dt>
                        <dd>{displayTime(confirmation.confirmed_at, zh)}</dd>
                      </div>
                      {confirmation.reason && (
                        <div>
                          <dt>{w('记录原因', 'Recorded reason')}</dt>
                          <dd>{confirmation.reason}</dd>
                        </div>
                      )}
                    </dl>
                    {(disconnect || change) && (
                      <div className="tb-change-impact-final-action">
                        <dl>
                          <div>
                            <dt>{w('原任务来源', 'Original task source')}</dt>
                            <dd><code>Teambition · {confirmation.project_id}</code></dd>
                          </div>
                          <div>
                            <dt>{w('新任务来源', 'New task source')}</dt>
                            <dd>
                              {change
                                ? <code>Teambition · {change.target.target_project.name} · {change.target.target_project.id}</code>
                                : w('Memhub 原生任务', 'Memhub native tasks')}
                            </dd>
                          </div>
                          {change && (
                            <div>
                              <dt>{w('新目标组织', 'New target organization')}</dt>
                              <dd><code>{change.target.target_project.organization_id}</code></dd>
                            </div>
                          )}
                        </dl>
                        <Checkbox
                          value={actionAcknowledged}
                          disabled={busy}
                          onChange={setActionAcknowledged}
                        >
                          {change
                            ? w(
                                '我确认将本团队从上述原项目切换到已核验的新项目。旧会话仅供追溯，继续前须重新选择任务或暂不绑定。',
                                'I confirm switching this team from the original project above to the verified target. Old sessions are historical context. Select a current task or no task before continuing.',
                              )
                            : w(
                                '我确认解除上述原项目关联并恢复 Memhub 原生任务，清除本实例此团队全部成员的 TB 个人授权；其他团队不受影响。重新接入时每位成员须重新授权。',
                                'I confirm leaving the original project and restoring Memhub native tasks. Remove every member’s Teambition personal grant for this team on this instance. Other teams are unaffected. Every member must authorize again when reconnecting.',
                              )}
                        </Checkbox>
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </div>
      </Modal.Body>
      <Modal.Footer>
        {!confirmation && (
          <span className="tb-change-impact-footer-note">
            {blocked
              ? w(
                  '本团队有效领取未处理，不能确认离开',
                  'Active claims in this team must be resolved before confirmation',
                )
              : reasonRequired
                ? w(
                    '须填写原因并勾选明确确认',
                    'Enter a reason and explicitly acknowledge the unknown writes',
                  )
                : w(
                    '仅保存预览确认，任务来源保持不变',
                    'Only the preview acknowledgement is saved; the task source remains unchanged',
                  )}
          </span>
        )}
        <Button className="tb-change-impact-close" disabled={busy} onClick={onClose}>
          <X size={15} />
          {w('关闭', 'Close')}
        </Button>
        {preview && (
          <Button
            className="tb-change-impact-refresh"
            disabled={busy}
            loading={pending === 'preview'}
            onClick={() => void loadPreview(preview.project.id)}
          >
            <RefreshCw size={15} />
            {w('重新预览', 'Refresh preview')}
          </Button>
        )}
        {preview && !confirmation && (
          <Button
            className="tb-change-impact-confirm"
            type="primary"
            disabled={!canConfirm}
            loading={pending === 'confirm'}
            onClick={() => void confirmPreview()}
          >
            <Check size={15} />
            {reasonRequired
              ? w('确认未知写入，不变更来源', 'Acknowledge unknown writes without changing source')
              : w('记录预览确认', 'Record preview acknowledgement')}
          </Button>
        )}
        {(disconnect || change) && preview && confirmation && !actionResultUnknown && (
          <Button
            className="tb-change-impact-confirm"
            type="primary"
            disabled={!actionAcknowledged || busy}
            loading={pending === 'disconnect' || pending === 'apply'}
            onClick={() => void (change ? applyProject() : disconnectProject())}
          >
            <Check size={15} />
            {change
              ? w('确认更换并切换', 'Confirm change and switch')
              : w('确认解除并恢复原生', 'Confirm disconnect and restore native tasks')}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}

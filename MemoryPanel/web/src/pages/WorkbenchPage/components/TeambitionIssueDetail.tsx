import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button } from 'tea-component';
import {
  Bot,
  Check,
  CheckCircle2,
  Circle,
  Clock3,
  ExternalLink,
  FileText,
  GitBranch,
  History,
  ListChecks,
  MessageSquare,
  RefreshCw,
  UserX,
} from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import {
  safeTeambitionTaskUrl,
  teambitionAdminApi,
  teambitionConnectionApi,
  type TeambitionIssueStage,
  type TeambitionIssueView,
} from './teambition-connection-api';
import type { TeambitionAgentOption } from './TeambitionTaskBrowser';
import { TaskDescriptionBody } from './TaskDescription';
import { TaskAttachments } from './TaskAttachments';
import TeambitionComments from './TeambitionComments';
import TeambitionReleaseDialog from './TeambitionReleaseDialog';
import { tbCriteriaProgress } from '../utils/tb-criteria';
import '../styles/teambition-execution.css';

type LocalizedText = readonly [zh: string, en: string];

const CLAIM_REASON_TEXT: Record<string, LocalizedText> = {
  teambition_disabled: ['TB 接入已停用', 'Teambition integration is disabled'],
  work_item_missing: ['尚未登记 Agent 工作项', 'No Agent work item is registered'],
  spec_not_claimable: ['Spec 任务不可由 Agent 领取', 'Spec tasks cannot be claimed by an Agent'],
  triage_not_ready: ['尚未标记为可由 Agent 处理', 'The task is not marked as ready for an Agent'],
  already_assigned: ['任务已分配给其他 Agent', 'The task is already assigned to an Agent'],
  stage_not_claimable: ['当前阶段不可领取', 'The current stage is not claimable'],
  already_claimed: ['任务已被领取', 'The task is already claimed'],
  task_done: ['TB 任务已完成', 'The Teambition task is completed'],
  task_archived: ['TB 任务已归档', 'The Teambition task is archived'],
  status_unmapped: ['TB 状态未映射', 'The Teambition status is unmapped'],
  dependency_check_required: ['需要完整检查前置依赖', 'A full dependency check is required'],
  blocker_check_required: ['需要检查前置任务状态', 'Blocker statuses must be checked'],
  dependency_check_unavailable: ['暂时无法完整检查前置依赖', 'The dependency check is unavailable'],
  blocker_cancelled: [
    '前置任务已取消，需要重新确认依赖',
    'A blocker was cancelled and needs review',
  ],
  blocker_unknown: ['前置任务状态未知', 'A blocker has an unknown status'],
  blocker_open: ['前置任务尚未完成', 'A blocker is still open'],
};

// Keep raw protocol codes out of the UI. Codes not in this server-derived list
// intentionally fall back to a generic message instead of echoing input.
const ERROR_TEXT: Record<string, LocalizedText> = {
  INVALID_USER_KEY: ['登录凭据无效，请重新登录', 'Your credentials are invalid. Sign in again.'],
  NOT_TEAM_MEMBER: ['当前用户不是该团队成员', 'You are not a member of this team'],
  INVALID_REQUEST_BODY: ['请求内容无效', 'The request body is invalid'],
  INVALID_TASK_ID: ['任务标识无效', 'The task ID is invalid'],
  MISSING_TASK_ID: ['缺少任务标识', 'The task ID is missing'],
  MISSING_PROJECT_ID: ['缺少 TB 项目标识', 'The Teambition project ID is missing'],
  TB_AGENT_NOT_BOUND: ['当前任务未关联本人 Agent', 'The task is not linked to your Agent'],
  TB_AGENT_NOT_OWNED: ['当前 Agent 不属于本人', 'The selected Agent does not belong to you'],
  TB_AUTHORIZATION_CHANGED: [
    'TB 授权已变化，请重新授权',
    'Teambition authorization changed. Authorize again.',
  ],
  TB_AUTH_REJECTED: ['TB 拒绝了当前授权', 'Teambition rejected the current authorization'],
  TB_AUTH_REQUIRED: ['需要重新授权 TB 账号', 'Teambition authorization is required'],
  TB_BINDING_IDENTITY_CHANGED: [
    '任务关联身份已变化，请重新关联',
    'The binding identity changed. Link the task again.',
  ],
  TB_BINDING_NOT_FOUND: ['未找到任务关联记录', 'The task binding was not found'],
  TB_BINDING_STALE: [
    '任务关联已过期，请刷新后重试',
    'The task binding is stale. Refresh and retry.',
  ],
  TB_BINDING_STORE_INVALID: ['任务关联数据不可用', 'The task binding data is unavailable'],
  TB_COLLABORATION_STORE_INVALID: ['协作记录不可用', 'Collaboration data is unavailable'],
  TB_CROSS_PROJECT: [
    '任务不属于当前 TB 项目',
    'The task belongs to a different Teambition project',
  ],
  TB_DETAIL_MISMATCH: [
    'TB 任务详情与关联信息不一致',
    'Teambition task details do not match the binding',
  ],
  TB_GRANT_CHANGED: ['TB 授权已变化，请重新授权', 'The Teambition grant changed. Authorize again.'],
  TB_GRAPH_INCOMPLETE: [
    '任务关系数据不完整，请稍后重试',
    'The task graph is incomplete. Try again later.',
  ],
  TB_LEGACY_TASK_ID_INVALID: ['历史任务标识无效', 'The legacy task ID is invalid'],
  TB_LEGACY_TASK_NOT_MAPPED: ['历史任务尚未迁移', 'The legacy task has not been migrated'],
  TB_MCP_INVALID_RESPONSE: ['TB 返回了无法识别的响应', 'Teambition returned an invalid response'],
  TB_MCP_RESPONSE_TOO_LARGE: ['TB 响应过大，无法读取', 'The Teambition response is too large'],
  TB_MCP_UPSTREAM_ERROR: ['TB 服务暂时异常', 'The Teambition service returned an error'],
  TB_NOT_CONFIGURED: ['尚未配置 TB 接入', 'Teambition integration is not configured'],
  TB_NOT_CONNECTED: ['TB 尚未连接，请重新授权', 'Teambition is not connected. Authorize again.'],
  TB_WRITE_DISABLED: [
    '部署方已停用任务写入，本次操作未同步到 TB。',
    'Task writes are disabled by the deployment. This operation was not synced to Teambition.',
  ],
  TB_WRITE_REAUTH_REQUIRED: [
    '本人授权不包含任务写入权限，本次操作未同步到 TB。请重新授权。',
    'Your personal authorization does not include task write permission. This operation was not synced to Teambition. Authorize again.',
  ],
  TB_WRITE_INDETERMINATE: [
    'TB 写入结果不明，本次操作不能记为已同步。请先按原请求编号对账，不要换号重发。',
    'The Teambition write outcome is unknown. Do not mark this operation as synced. Reconcile using the original request ID and do not resend with a new ID.',
  ],
  TB_OPERATION_UNSUPPORTED: ['当前操作不受支持', 'This operation is unsupported'],
  TB_PROJECT_NOT_AUTHORIZED: [
    '当前账号无权访问该 TB 项目',
    'You are not authorized for this Teambition project',
  ],
  TB_QUERY_UNAVAILABLE: ['TB 查询暂时不可用', 'Teambition queries are temporarily unavailable'],
  TB_REMOTE_CHANGED: [
    'TB 任务已被修改，请刷新后重试',
    'The Teambition task changed. Refresh and retry.',
  ],
  TB_RELEASE_FORBIDDEN: ['当前身份不能释放该领取', 'This identity cannot release the claim'],
  TB_RELEASE_REASON_REQUIRED: [
    '强制释放必须填写原因',
    'A reason is required for forced release',
  ],
  TB_NOT_CLAIMED: ['任务当前没有有效领取', 'The task has no active claim'],
  TB_REVISION_CONFLICT: [
    '任务版本已变化，请刷新后重试',
    'The task revision changed. Refresh and retry.',
  ],
  TB_SCOPE_NOT_AUTHORIZED: [
    '当前 TB 授权范围不足',
    'The current Teambition authorization scope is insufficient',
  ],
  TB_TASK_NOT_FOUND: [
    'TB 任务不存在或已被删除',
    'The Teambition task was not found or was deleted',
  ],
  TB_TASK_PROJECT_MISMATCH: [
    'TB 任务与项目不匹配',
    'The Teambition task does not match the project',
  ],
  TB_TASK_UNAVAILABLE: ['TB 任务当前不可用', 'The Teambition task is unavailable'],
  TB_TEAM_UNVERIFIED: ['无法核验任务所属团队', 'The team owning this task could not be verified'],
  TB_TOOL_NOT_ALLOWED: ['当前 TB 工具调用未获允许', 'This Teambition tool call is not allowed'],
  TB_UPSTREAM_ERROR: ['TB 上游服务异常', 'The Teambition upstream service returned an error'],
  TB_UPSTREAM_UNAVAILABLE: [
    'TB 上游服务暂时不可用',
    'The Teambition upstream service is unavailable',
  ],
  TB_USER_INVALID: ['TB 用户身份无效', 'The Teambition user identity is invalid'],
  TB_USER_MISMATCH: ['TB 用户身份不一致', 'The Teambition user identity does not match'],
};

function localizedText(text: LocalizedText | undefined, zh: boolean): string {
  return text ? text[zh ? 0 : 1] : '';
}

function requestErrorText(error: unknown, zh: boolean): string {
  const rawMessage =
    error instanceof ApiError
      ? error.rawMessage
      : error instanceof Error
        ? error.message
        : undefined;
  const message = localizedText(ERROR_TEXT[rawMessage?.trim() ?? ''], zh);
  return (
    message || (zh ? '服务返回了未识别的错误。' : 'The server returned an unrecognized error.')
  );
}

function displayTime(value: string, zh: boolean): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(zh ? 'zh-CN' : 'en-US');
}

function operationLabel(operation: string, zh: boolean): string {
  const labels: Record<string, LocalizedText> = {
    prepare: ['登记工作项', 'Prepare work item'],
    create: ['创建任务', 'Create task'],
    update: ['修改任务', 'Update task'],
    comment: ['发表评论', 'Comment'],
    dependency: ['添加前置依赖', 'Add dependency'],
    claim: ['领取任务', 'Claim task'],
    release: ['释放领取', 'Release claim'],
    complete: ['Agent 验收', 'Agent acceptance'],
  };
  return localizedText(labels[operation], zh) || (zh ? '其他操作' : 'Other operation');
}

function operationStateLabel(state: string, zh: boolean): string {
  const labels: Record<string, LocalizedText> = {
    pending: ['待确认', 'Pending'],
    applied: ['已应用', 'Applied'],
    claimed: ['已领取', 'Claimed'],
    released: ['已释放', 'Released'],
    accepted: ['已验收', 'Accepted'],
    failed: ['失败', 'Failed'],
    indeterminate: ['结果不明', 'Outcome unknown'],
  };
  return localizedText(labels[state], zh) || (zh ? '状态未识别' : 'Unrecognized state');
}

export default function TeambitionIssueDetail({
  teamId,
  agentId,
  taskId,
  agents,
  projectId,
  externalId,
  onSelectTask,
}: {
  teamId: string;
  agentId: string;
  taskId: string;
  agents: TeambitionAgentOption[];
  projectId?: string;
  externalId?: string;
  onSelectTask?: (taskId: string) => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
  const [task, setTask] = useState<TeambitionIssueView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [liveError, setLiveError] = useState('');
  const [canManage, setCanManage] = useState<boolean | null>(null);
  const [managementError, setManagementError] = useState('');
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [releaseReason, setReleaseReason] = useState('');
  const [releasePending, setReleasePending] = useState(false);
  const [releaseError, setReleaseError] = useState('');
  const [releaseNotice, setReleaseNotice] = useState('');
  const sequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const releaseRequest = useRef<AbortController | null>(null);
  const releaseRequestId = useRef('');

  const load = useCallback(async () => {
    const current = ++sequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setLoading(true);
    setTask(null);
    setError('');
    setLiveError('');
    setCanManage(null);
    setManagementError('');
    setReleaseOpen(false);
    setReleaseNotice('');
    releaseRequest.current?.abort();
    releaseRequest.current = null;
    setReleasePending(false);
    setReleaseError('');
    void teambitionAdminApi.status(teamId, controller.signal).then((result) => {
      if (current === sequence.current && !controller.signal.aborted) {
        setCanManage(result.can_manage);
      }
    }).catch((requestError) => {
      if (current === sequence.current && !controller.signal.aborted) {
        setManagementError(requestErrorText(requestError, zh));
      }
    });
    try {
      const result = await teambitionConnectionApi.getIssue(
        teamId,
        agentId,
        taskId,
        controller.signal,
        projectId && externalId ? { project_id: projectId, external_id: externalId } : undefined,
      );
      if (current === sequence.current && !controller.signal.aborted) {
        setTask(result);
        setLoading(false);
      }
      return;
    } catch (requestError) {
      if (current !== sequence.current || controller.signal.aborted) return;
      setLiveError(requestErrorText(requestError, zh));
    }

    try {
      const result = await teambitionConnectionApi.trace(
        teamId,
        agentId,
        taskId,
        controller.signal,
      );
      if (current === sequence.current && !controller.signal.aborted) setTask(result);
    } catch (traceError) {
      if (current === sequence.current && !controller.signal.aborted) {
        setError(
          w(
            `TB 实时读取和本地追溯均不可用。${requestErrorText(traceError, true)}`,
            `Both the live Teambition read and local trace are unavailable. ${requestErrorText(traceError, false)}`,
          ),
        );
      }
    } finally {
      if (current === sequence.current && !controller.signal.aborted) setLoading(false);
    }
  }, [agentId, externalId, projectId, taskId, teamId, w, zh]);

  useEffect(() => {
    void load();
    return () => {
      sequence.current += 1;
      activeRequest.current?.abort();
      releaseRequest.current?.abort();
    };
  }, [load]);

  function openReleaseDialog() {
    releaseRequestId.current = `web-release-${crypto.randomUUID()}`;
    setReleaseReason('');
    setReleaseError('');
    setReleaseNotice('');
    setReleaseOpen(true);
  }

  async function releaseClaim(forced: boolean) {
    if (!task?.claim || !task.work_item || releasePending) return;
    const reason = releaseReason.trim();
    if (forced && !reason) return;
    const controller = new AbortController();
    releaseRequest.current?.abort();
    releaseRequest.current = controller;
    setReleasePending(true);
    setReleaseError('');
    try {
      const result = await teambitionConnectionApi.releaseIssue(
        teamId,
        agentId,
        {
          task_id: task.task_id,
          expected_revision: task.work_item.revision,
          request_id: releaseRequestId.current,
          ...(forced ? { reason } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setTask(result);
      setReleaseOpen(false);
      setReleaseReason('');
      setReleaseNotice(
        w('领取已释放，TB 任务完成状态未改变。', 'Claim released. The Teambition completion state is unchanged.'),
      );
    } catch (requestError) {
      if (!controller.signal.aborted) setReleaseError(requestErrorText(requestError, zh));
    } finally {
      if (releaseRequest.current === controller) {
        releaseRequest.current = null;
        setReleasePending(false);
      }
    }
  }

  const agentName = useCallback(
    (id: string) => agents.find((agent) => agent.id === id)?.name ?? id,
    [agents],
  );
  const stageName = useCallback(
    (stage: TeambitionIssueStage) =>
      zh
        ? {
            backlog: '待规划',
            todo: '待开发',
            in_progress: '开发中',
            in_review: '待验收',
            done: '已完成',
            cancelled: '已取消',
          }[stage]
        : stage.replaceAll('_', ' '),
    [zh],
  );
  const writebackLabel = useCallback(
    (state: string) => {
      const labels = zh
        ? {
            applied: '已回写 TB 并回读确认',
            disabled: '仅保存在 Memhub，未回写 TB',
            failed: 'TB 明确拒绝回写',
            indeterminate: '回写结果不明，请先对账',
          }
        : {
            applied: 'Written to Teambition and verified by read-back',
            disabled: 'Stored in Memhub only; Teambition write-back is disabled',
            failed: 'Teambition rejected the write-back',
            indeterminate: 'Write-back outcome is unknown; reconcile before retrying',
          };
      return (
        labels[state as keyof typeof labels] ??
        (zh ? '回写状态未识别' : 'Unrecognized write-back state')
      );
    },
    [zh],
  );
  const attachmentStatusLabel = useCallback(
    (attachment: TeambitionIssueView['attachments']['remote'][number]) => {
      if (attachment.state === 'applied') {
        return w(
          '已上传 TB，并已核对评论附件',
          'Uploaded to Teambition and verified on the comment',
        );
      }
      if (attachment.state === 'indeterminate') {
        return attachment.reason === 'TB_ATTACHMENT_UNVERIFIED'
          ? w(
              '评论已找到，但附件尚未核对成功。普通刷新不会完成对账，请按原请求对账',
              'The comment was found, but its attachment is not verified. A normal refresh does not reconcile it. Reconcile the original request.',
            )
          : w(
              '上传或回读结果不明。普通刷新不会完成对账，请使用原请求编号对账，不要换号重发',
              'The upload or read-back outcome is unknown. A normal refresh does not reconcile it. Use the original request ID to reconcile and do not resend with a new ID.',
            );
      }
      if (
        attachment.reason === 'TB_ATTACHMENT_NOT_APPLIED' ||
        attachment.reason === 'TB_ATTACHMENT_UPLOAD_REJECTED'
      ) {
        return w(
          '上次上传未成功，图片仅保存在 Memhub',
          'The earlier upload did not succeed. The image is stored in Memhub only.',
        );
      }
      if (attachment.reason === 'TB_ATTACHMENT_WRITE_UNSUPPORTED') {
        return w(
          'TB 当前不支持附件上传，图片仅保存在 Memhub',
          'Teambition does not support this attachment upload. The image is stored in Memhub only.',
        );
      }
      return w(
        '仅保存在 Memhub，未上传 TB（附件上传未启用）',
        'Stored in Memhub only. Teambition attachment upload is disabled.',
      );
    },
    [w],
  );

  if (loading) {
    return (
      <div className="tb-execution-detail" aria-busy="true">
        <p role="status" className="tb-execution-empty">
          {w('正在读取执行详情…', 'Loading execution details…')}
        </p>
      </div>
    );
  }
  if (!task) {
    return (
      <div className="tb-execution-detail">
        <Alert type="error">{error}</Alert>
        <Button onClick={() => void load()}>
          <RefreshCw size={15} /> {w('重试', 'Retry')}
        </Button>
      </div>
    );
  }

  const localOnly = task.trace_source === 'local';
  const liveMappedStage =
    !localOnly && task.teambition_enabled !== false ? task.external.mapped_stage : undefined;
  const teambitionStatus =
    localOnly || task.teambition_enabled === false
      ? w('TB 状态 · 未读取', 'Teambition status · Not read')
      : liveMappedStage
        ? `${w('TB 状态', 'Teambition status')} · ${stageName(liveMappedStage)}`
        : task.external.mapped_stage === undefined
          ? w('TB 状态 · 服务未提供', 'Teambition status · Not provided by server')
          : w('TB 状态 · 未映射', 'Teambition status · Unmapped');
  const workItemStatus = task.work_item
    ? `${w('工作项', 'Work item')} · ${stageName(task.work_item.stage)}`
    : w('工作项 · 未登记', 'Work item · Not registered');
  const originalUrl = safeTeambitionTaskUrl(task.external.url);
  const acceptanceItems = task.acceptance?.items ?? task.issue.acceptance;
  const acceptanceDone = acceptanceItems.filter((item) => item.done).length;
  const ownAcceptances = task.trace.acceptances.filter((entry) => entry.agent_id === agentId);
  const latestAcceptance = ownAcceptances.at(-1);
  const evidence = latestAcceptance?.evidence ?? task.issue.evidence;
  const retainedEvidence = evidence.trim() ? evidence : '';
  const descriptionCriteria = tbCriteriaProgress(task.description);
  const remoteByCommentFile = new Map(
    task.attachments.remote
      .filter((attachment) => attachment.comment_id && attachment.attachment_id)
      .map((attachment) => [
        JSON.stringify([attachment.comment_id, attachment.attachment_id]),
        attachment,
      ]),
  );
  const comments = task.issue.comments
    .filter((comment) => comment.kind === 'comment')
    .map((comment) => ({
      ...comment,
      files: comment.files.map((file) => {
        const remote = remoteByCommentFile.get(JSON.stringify([comment.id, file.id]));
        return !file.name?.trim() && remote?.name ? { ...file, name: remote.name } : file;
      }),
    }));
  const commentFileKeys = new Set(
    comments.flatMap((comment) =>
      comment.files.map((file) => JSON.stringify([comment.id, file.id])),
    ),
  );
  const attachmentStatusItems = task.attachments.remote.filter((attachment) => {
    const shownWithComment =
      attachment.state === 'applied' &&
      attachment.comment_id &&
      attachment.attachment_id &&
      commentFileKeys.has(JSON.stringify([attachment.comment_id, attachment.attachment_id]));
    return !shownWithComment;
  });
  const teambitionDone =
    !localOnly &&
    task.teambition_enabled !== false &&
    (task.external.is_done || liveMappedStage === 'done');
  const claimReasons = [
    ...new Set(
      task.readiness.reasons
        .map((reason) => localizedText(CLAIM_REASON_TEXT[reason], zh))
        .filter(Boolean),
    ),
  ];
  const hasSummary = Boolean(
    task.claim || acceptanceItems.length > 0 || task.trace.sessions.length > 0 || task.acceptance,
  );
  const executionEvents = [
    ...task.trace.claims.map((entry) => ({
      key: `claim-${entry.agent_id}-${entry.at}`,
      at: entry.at,
      label: `${agentName(entry.agent_id)} · ${operationStateLabel(entry.state, zh)}`,
      detail: entry.release
        ? `${w('释放操作', 'Released by')} ${agentName(entry.release.agent_id)} · ${entry.release.role} · ${entry.release.request_id}`
        : null,
      releaseReason: entry.release?.reason ?? null,
      state: entry.state,
    })),
    ...task.trace.operations.map((entry, index) => ({
      key: `operation-${entry.operation}-${entry.at}-${index}`,
      at: entry.at,
      label: operationLabel(entry.operation, zh),
      detail: null,
      releaseReason: null,
      state: entry.state,
    })),
  ].sort((left, right) => right.at.localeCompare(left.at));
  const failedOperations = task.trace.operations.filter((entry) => entry.state === 'failed').length;
  const indeterminateOperations = task.trace.operations.filter(
    (entry) => entry.state === 'indeterminate',
  ).length;
  const selfRelease = task.claim?.agent_id === agentId;
  const forcedRelease = task.claim !== null && !selfRelease && canManage === true;
  const releaseUnavailable = task.claim !== null && !selfRelease && canManage !== true;

  return (
    <div className="tb-execution-detail">
      <div className="tb-execution-heading">
        <div>
          <h2>{task.title || w('TB 历史任务', 'Teambition historical task')}</h2>
          <div className="tb-execution-identifiers">
            <span
              className={`issue-stage${liveMappedStage ? ` issue-stage--${liveMappedStage}` : ''}`}
            >
              {teambitionStatus}
            </span>
            {(task.work_item || !teambitionDone) && (
              <span
                className={`issue-stage${
                  task.work_item ? ` issue-stage--${task.work_item.stage}` : ''
                }`}
              >
                {workItemStatus}
              </span>
            )}
            <code>{task.task_id}</code>
            <span>{task.external.external_id}</span>
          </div>
        </div>
        <Button
          type="text"
          className="tb-execution-refresh"
          onClick={() => void load()}
          title={w('刷新执行详情', 'Refresh execution details')}
          aria-label={w('刷新 TB 执行详情', 'Refresh Teambition execution details')}
        >
          <RefreshCw size={16} />
        </Button>
      </div>

      {error && <Alert type="error">{error}</Alert>}
      {releaseNotice && <Alert type="success">{releaseNotice}</Alert>}
      {localOnly && (
        <Alert type="warning">
          {w(
            `TB 实时内容不可用（${liveError || '原因未识别'}）。当前仅展示 Memhub 本地记录，TB 标题、正文和最新状态未读取。`,
            `Live Teambition content is unavailable (${liveError || 'unrecognized reason'}). Only Memhub local records are shown. The Teambition title, description and current status were not read.`,
          )}
        </Alert>
      )}
      {task.remote_changed && !localOnly && (
        <Alert type="warning">
          {w(
            'TB 任务在关联后已有更新，本页为最新实时读取结果。',
            'The Teambition task changed after linking. This page shows the latest live read.',
          )}
        </Alert>
      )}
      <div className="tb-execution-source">
        <span>{w('TB 原任务', 'Teambition source task')}</span>
        {originalUrl ? (
          <a href={originalUrl} target="_blank" rel="noopener noreferrer" title={originalUrl}>
            {task.external.external_id} <ExternalLink size={14} aria-hidden="true" />
          </a>
        ) : (
          <span>{task.external.external_id}</span>
        )}
        {task.external.is_done && !teambitionDone && (
          <span>{w('TB 已关闭', 'Closed in Teambition')}</span>
        )}
        {task.external.is_archived && <span>{w('TB 已归档', 'Archived in Teambition')}</span>}
      </div>

      {hasSummary && (
        <dl className="tb-execution-summary">
          {task.claim && (
            <div>
              <dt>
                <Bot size={15} /> {w('当前领取', 'Active claim')}
              </dt>
              <dd>
                <div className="tb-execution-claim-line">
                  <span>
                    {agentName(task.claim.agent_id)} · {displayTime(task.claim.claimed_at, zh)}
                  </span>
                  {(selfRelease || forcedRelease) && (
                    <Button
                      type={forcedRelease ? 'error' : 'primary'}
                      disabled={!task.work_item || releasePending}
                      onClick={openReleaseDialog}
                    >
                      <UserX size={15} />
                      {forcedRelease
                        ? w('强制释放领取', 'Force release claim')
                        : w('释放我的领取', 'Release my claim')}
                    </Button>
                  )}
                </div>
              </dd>
            </div>
          )}
          {acceptanceItems.length > 0 && (
            <div>
              <dt>
                <ListChecks size={15} /> {w('Agent 验收项', 'Agent acceptance criteria')}
              </dt>
              <dd>
                {acceptanceDone} / {acceptanceItems.length}
              </dd>
            </div>
          )}
          {task.trace.sessions.length > 0 && (
            <div>
              <dt>
                <MessageSquare size={15} /> {w('本人会话', 'My sessions')}
              </dt>
              <dd>{task.trace.sessions.length}</dd>
            </div>
          )}
          {task.acceptance && (
            <div>
              <dt>
                <CheckCircle2 size={15} /> {w('最近验收回写', 'Latest acceptance write-back')}
              </dt>
              <dd className={`tb-writeback tb-writeback--${task.acceptance.writeback.state}`}>
                {writebackLabel(task.acceptance.writeback.state)}
              </dd>
            </div>
          )}
        </dl>
      )}

      {releaseUnavailable && (
        <Alert type="info">
          {managementError || w(
            '只有原领取者或领取方团队所有者、管理员可以释放。',
            'Only the claimant or an owner or administrator of the claiming team can release it.',
          )}
        </Alert>
      )}

      {!teambitionDone && !task.ready && !task.claim && !task.acceptance && (
        <Alert type="warning">
          {w('当前不可由 Agent 领取', 'Not currently claimable by an Agent')}
          {claimReasons.length > 0 ? ` · ${claimReasons.join(w('；', '; '))}` : ''}
        </Alert>
      )}

      {!localOnly && task.description && (
        <section className="tb-execution-section">
          <div className="tb-execution-section-heading">
            <h3>
              <FileText size={17} /> {w('TB 任务描述', 'Teambition description')}
            </h3>
            {descriptionCriteria.total > 0 && (
              <span>
                {w('TB 描述验收标准', 'Description criteria')} {descriptionCriteria.done} /{' '}
                {descriptionCriteria.total}
              </span>
            )}
          </div>
          <div className="issue-markdown tb-execution-description">
            <TaskDescriptionBody taskId={task.task_id} body={task.description} />
          </div>
        </section>
      )}

      {!localOnly && (
        <TeambitionComments
          teamId={teamId}
          taskId={task.task_id}
          comments={comments}
          unavailable={task.warnings.includes('TB_COMMENTS_UNAVAILABLE')}
        />
      )}

      {acceptanceItems.length > 0 && (
        <section className="tb-execution-section">
          <div className="tb-execution-section-heading">
            <h3>
              <ListChecks size={17} /> {w('Agent 验收清单', 'Agent acceptance criteria')}
            </h3>
            <span>
              {acceptanceDone} / {acceptanceItems.length}
            </span>
          </div>
          <ul className="issue-acceptance">
            {acceptanceItems.map((item, index) => (
              <li key={`${index}-${item.text}`} className={item.done ? 'is-done' : ''}>
                {item.done ? <Check size={18} /> : <Circle size={18} />}
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(task.acceptance || retainedEvidence) && (
        <section className="tb-execution-section tb-execution-evidence">
          <h3>
            <CheckCircle2 size={17} /> {w('Agent 验收与回写', 'Agent acceptance and write-back')}
          </h3>
          {task.acceptance && (
            <p className="tb-execution-evidence-meta">
              {agentName(agentId)} · {displayTime(task.acceptance.submitted_at, zh)} ·{' '}
              {writebackLabel(task.acceptance.writeback.state)}
            </p>
          )}
          {retainedEvidence && <pre>{retainedEvidence}</pre>}
          {task.acceptance?.writeback.state === 'indeterminate' && (
            <Alert type="warning">
              {w(
                '不要重新提交同一验收。请先核对操作回执和 TB 原任务。',
                'Do not resubmit this acceptance. Reconcile the operation receipt and Teambition source task first.',
              )}
            </Alert>
          )}
          {task.acceptance?.writeback.state === 'failed' && (
            <Alert type="error">
              {w(
                'TB 明确拒绝了这次验收回写。本地 Agent 验收记录仍保留，TB 原任务未确认更新。',
                'Teambition rejected this acceptance write-back. The local Agent acceptance remains recorded, but the Teambition task was not confirmed as updated.',
              )}
            </Alert>
          )}
          {task.acceptance?.writeback.state === 'disabled' && (
            <Alert type="warning">
              {w(
                '本次 Agent 验收仅保存在 Memhub，未回写 TB。',
                'This Agent acceptance is stored in Memhub only and was not written to Teambition.',
              )}
            </Alert>
          )}
        </section>
      )}

      {task.trace.sessions.length > 0 && (
        <section className="tb-execution-section">
          <h3>
            <History size={17} /> {w('本人会话追溯', 'My session trace')}
          </h3>
          <ul className="tb-execution-records">
            {task.trace.sessions.map((session) => (
              <li key={session.session_id}>
                <code>{session.session_id}</code>
                <span>
                  {w('最近活动', 'Last seen')} {displayTime(session.last_seen_at, zh)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {task.children.length > 0 && (
        <section className="tb-execution-section">
          <div className="tb-execution-section-heading">
            <h3>
              <GitBranch size={17} /> {w('子任务', 'Subtasks')}
            </h3>
            <span>
              {task.progress.done} / {task.progress.total}
            </span>
          </div>
          <div className="issue-related-list">
            {task.children.map((child) => (
              <button
                key={child.task_id}
                className="issue-related-row"
                disabled={!onSelectTask}
                onClick={() => onSelectTask?.(child.task_id)}
              >
                <span>{child.title || child.task_id}</span>
                <span className={`issue-stage issue-stage--${child.stage}`}>
                  {stageName(child.stage)}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {(task.trace.bound_at.length > 0 ||
        task.attachments.local.length > 0 ||
        task.attachments.remote.length > 0) && (
        <TaskAttachments key={task.task_id} taskId={task.task_id} readOnly />
      )}
      {attachmentStatusItems.length > 0 && (
        <section className="tb-execution-section">
          <h3>
            <FileText size={17} /> {w('TB 附件状态', 'Teambition attachment status')}
          </h3>
          <ul className="tb-execution-records">
            {attachmentStatusItems.map((attachment, index) => (
              <li key={`${attachment.name}-${index}`}>
                <span>{attachment.name}</span>
                <span className={`tb-writeback tb-writeback--${attachment.state}`}>
                  {attachmentStatusLabel(attachment)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {executionEvents.length > 0 && (
        <section className="tb-execution-section">
          <h3>
            <Clock3 size={17} /> {w('执行与回写记录', 'Execution and write-back activity')}
          </h3>
          {failedOperations > 0 && (
            <Alert type="warning">
              {w(
                `有 ${failedOperations} 条历史操作未成功。这些记录只表示对应请求的结果，请结合操作时间核对当前 TB 状态。`,
                `${failedOperations} earlier operation(s) did not succeed. These receipts describe their own requests only. Check their timestamps against the current Teambition state.`,
              )}
            </Alert>
          )}
          {indeterminateOperations > 0 && (
            <Alert type="warning">
              {w(
                `有 ${indeterminateOperations} 条历史操作结果不明，可能已经部分应用。重试前请先核对 TB 原任务和操作回执，不要直接重复提交。`,
                `${indeterminateOperations} earlier operation(s) have unknown outcomes and may have been partially applied. Reconcile the Teambition task and operation receipts before retrying.`,
              )}
            </Alert>
          )}
          <ul className="tb-execution-records">
            {executionEvents.map((event) => (
              <li key={event.key}>
                <span>
                  {event.label}
                  {event.detail && (
                    <small className="tb-execution-event-detail">{event.detail}</small>
                  )}
                  {event.releaseReason && (
                    <small className="tb-execution-release-reason">{event.releaseReason}</small>
                  )}
                </span>
                <span className={`tb-operation-state tb-operation-state--${event.state}`}>
                  {operationStateLabel(event.state, zh)}
                </span>
                <time dateTime={event.at}>{displayTime(event.at, zh)}</time>
              </li>
            ))}
          </ul>
        </section>
      )}

      {task.claim && (
        <TeambitionReleaseDialog
          visible={releaseOpen}
          forced={forcedRelease}
          claimantName={agentName(task.claim.agent_id)}
          operatorName={agentName(agentId)}
          reason={releaseReason}
          pending={releasePending}
          error={releaseError}
          onReasonChange={setReleaseReason}
          onClose={() => {
            if (!releasePending) setReleaseOpen(false);
          }}
          onConfirm={() => void releaseClaim(forcedRelease)}
        />
      )}
    </div>
  );
}

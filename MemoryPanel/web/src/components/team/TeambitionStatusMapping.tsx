import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Input, Modal, Select } from 'tea-component';
import { Check, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import { getErrorMessage } from '@/lib/error-message';
import {
  teambitionStatusDefaultsApi,
  type TeambitionIssueStage,
  type TeambitionStatusDefaultsView,
} from '@/pages/WorkbenchPage/components/teambition-connection-api';
import {
  STATUS_MAPPING_STAGES,
  teambitionStatusMappingApi,
  type TeambitionStatusMap,
  type TeambitionStatusMappingView,
} from './teambition-status-mapping-api';
import {
  createStatusDisplayNameForState,
  type TeambitionStatusNamesState,
} from './teambition-status-name';
import './teambition-status-mapping.css';

type DraftRow = {
  key: number;
  statusId: string;
  statusName: string;
  stage: TeambitionIssueStage;
};

type Review = {
  projectId: string;
  baseRevision: number;
  baseMap: TeambitionStatusMap;
  statusMap: TeambitionStatusMap;
  statusNames: Record<string, string>;
  requestId: string;
  migrationDraft: boolean;
  adoptShared: boolean;
};

type ReadResult = {
  mapping: TeambitionStatusMappingView;
  defaults: TeambitionStatusDefaultsView | null;
};

export interface TeambitionStatusMappingPublished {
  mapping: TeambitionStatusMappingView;
  defaults: TeambitionStatusDefaultsView | null;
}

const ERROR_TEXT: Record<string, [string, string]> = {
  TB_MANAGEMENT_FORBIDDEN: [
    '当前账号没有有效团队管理权限，发布已拒绝，原共享映射保持不变。',
    'You do not have active team management permission. Publication was rejected and the active shared mapping is unchanged.',
  ],
  TB_PROJECT_MANAGEMENT_UNVERIFIED: [
    '无法核验当前账号同时具有该 TB 项目的管理权限。项目查看或任务编辑权限不足以发布，当前部署也可能尚无可靠的权限证明接口。原共享映射保持不变。',
    'The service cannot verify that you also manage this Teambition project. Project viewing or task editing is insufficient, and this deployment may not yet have reliable management evidence. The active shared mapping is unchanged.',
  ],
  TB_STATUS_WORKFLOW_UNVERIFIED: [
    '服务端无法按实际工作流核对全部状态 ID。请核对真实状态 ID 后重试，原共享映射保持不变。',
    'The service could not verify every status ID against the actual workflow. Check the real status IDs and retry. The active shared mapping is unchanged.',
  ],
  TB_STATUS_MAPPING_INVALID: [
    '服务端校验未通过。请检查状态 ID 和阶段，原共享映射保持不变。',
    'Server validation failed. Check the status IDs and stages. The active shared mapping is unchanged.',
  ],
  TB_STATUS_MAPPING_CHANGED: [
    '共享映射版本已变化，本次发布未生效。请读取最新映射并重新核对，原草稿会保留。',
    'The shared mapping revision changed and this publication was not applied. Read the latest mapping and review again. Your draft is preserved.',
  ],
  TB_REQUEST_CONFLICT: [
    '请求编号已用于其他映射或目标，本次发布未生效。请重新核对后再试。',
    'This request ID was already used for another mapping or target. Publication was not applied. Review the change before retrying.',
  ],
  TB_STATUS_MAPPING_PAGE_MANAGED_REQUIRED: [
    '该团队仍由部署配置管理，不能通过页面发布共享映射。请先按迁移流程交接管理权。',
    'This team is managed by deployment configuration. Complete the management migration before publishing a shared mapping here.',
  ],
  TB_PROJECT_NOT_AUTHORIZED: [
    '当前账号没有该项目所需授权，发布已拒绝，原共享映射保持不变。',
    'You are not authorized for this project. Publication was rejected and the active shared mapping is unchanged.',
  ],
};

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.rawMessage?.trim() ?? '' : '';
}

function mappingErrorText(error: unknown, zh: boolean): string {
  const text = ERROR_TEXT[errorCode(error)];
  return text ? text[zh ? 0 : 1] : getErrorMessage(error);
}

async function readCurrent(teamId: string, signal: AbortSignal): Promise<ReadResult> {
  const mapping = await teambitionStatusMappingApi.view(teamId, signal);
  if (!mapping.configured) return { mapping, defaults: null };
  const defaults = await teambitionStatusDefaultsApi.view(teamId, signal);
  if (!defaults.configured || defaults.project_id !== mapping.project_id) {
    throw new Error('Teambition status mapping and defaults belong to different projects');
  }
  return { mapping, defaults };
}

function inactiveDefaults(defaults: TeambitionStatusDefaultsView | null) {
  return (defaults?.stages ?? []).filter(
    (stage) => stage.default_status_id !== null && !stage.default_effective,
  );
}

function sameStageMap(left: TeambitionStatusMap, right: TeambitionStatusMap): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key]);
}

function mappingForReview(view: TeambitionStatusMappingView): TeambitionStatusMap {
  return !view.published && view.management_source === 'page'
    ? view.draft_status_map ?? view.status_map
    : view.status_map;
}

function mapChanges(review: Review) {
  const ids = [
    ...Object.keys(review.baseMap),
    ...Object.keys(review.statusMap).filter((id) => !(id in review.baseMap)),
  ];
  return ids.flatMap((statusId) => {
    const before = review.baseMap[statusId];
    const after = review.statusMap[statusId];
    if (before === after) return [];
    return [{ statusId, before, after }];
  });
}

export default function TeambitionStatusMapping({
  teamId,
  statusNames = {},
  statusNamesState = 'idle',
  guideStage = null,
  onPublished,
}: {
  teamId: string;
  /** Optional workflow display names. Status IDs remain the only values submitted to Panel. */
  statusNames?: Record<string, string>;
  statusNamesState?: TeambitionStatusNamesState;
  guideStage?: TeambitionIssueStage | null;
  onPublished?: (result: TeambitionStatusMappingPublished) => void | Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
  const [view, setView] = useState<TeambitionStatusMappingView | null>(null);
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [editing, setEditing] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [reviewErrorCode, setReviewErrorCode] = useState('');
  const [pending, setPending] = useState<'load' | 'publish' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ type: 'success' | 'info' | 'warning'; text: string } | null>(null);
  const [invalidDefaults, setInvalidDefaults] = useState<ReturnType<typeof inactiveDefaults>>([]);
  const [localStatusNames, setLocalStatusNames] = useState<Record<string, string>>({});
  const [needsReconciliation, setNeedsReconciliation] = useState(false);
  const [adoptSharedOnly, setAdoptSharedOnly] = useState(false);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const nextRowKey = useRef(1);

  const stageName = useCallback(
    (stage: TeambitionIssueStage | undefined) =>
      stage ? t(`team.taskSource.stage.${stage}`) : w('未映射', 'Unmapped'),
    [t, w],
  );

  const load = useCallback(async (
    preserveDraft = false,
    conflictRefresh = false,
    reconciling = false,
  ) => {
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('load');
    setError('');
    if (!preserveDraft) {
      setView(null);
      setEditing(false);
      setRows([]);
      setReview(null);
      setReviewError('');
      setReviewErrorCode('');
      setAdoptSharedOnly(false);
    }
    try {
      const result = await readCurrent(teamId, controller.signal);
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      if (reconciling && onPublished) {
        await onPublished(result);
        if (sequence !== requestSequence.current || controller.signal.aborted) return;
      }
      setView(result.mapping);
      setInvalidDefaults(inactiveDefaults(result.defaults));
      setNeedsReconciliation(false);
      if (conflictRefresh) {
        setReview(null);
        setReviewError('');
        setReviewErrorCode('');
        setNotice({
          type: 'info',
          text: w(
            `已读取版本 ${result.mapping.revision}，草稿仍保留。请核对与新版本的差异后重新确认。`,
            `Revision ${result.mapping.revision} is loaded and your draft is preserved. Review it against the new revision before confirming.`,
          ),
        });
      } else if (reconciling) {
        setNotice({
          type: 'success',
          text: w(
            '已重新读取共享映射和团队默认值，可以核对当前生效结果。',
            'The shared mapping and team defaults have been reread. You can now verify the active result.',
          ),
        });
      } else if (!preserveDraft) {
        setNotice(null);
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(mappingErrorText(requestError, zh));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }, [teamId, w, zh, onPublished]);

  useEffect(() => {
    setLocalStatusNames({});
    setNotice(null);
    setNeedsReconciliation(false);
    void load();
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [load]);

  function startEdit() {
    if (!view || pending || needsReconciliation) return;
    const entries = Object.entries(mappingForReview(view));
    setRows(entries.length > 0
      ? entries.map(([statusId, stage]) => ({
          key: nextRowKey.current++,
          statusId,
          statusName: localStatusNames[statusId] ?? statusNames[statusId] ?? '',
          stage,
        }))
      : [{ key: nextRowKey.current++, statusId: '', statusName: '', stage: 'todo' }]);
    setEditing(true);
    setAdoptSharedOnly(false);
    setError('');
    setNotice(null);
  }

  function cancelEdit() {
    if (pending) return;
    setEditing(false);
    setRows([]);
    setReview(null);
    setReviewError('');
    setReviewErrorCode('');
    setError('');
    setAdoptSharedOnly(false);
  }

  function updateRow(key: number, patch: Partial<Omit<DraftRow, 'key'>>) {
    setRows((current) => current.map((row) => row.key === key ? { ...row, ...patch } : row));
  }

  function validateDraft(): { statusMap: TeambitionStatusMap; names: Record<string, string> } | null {
    const entries: Array<[string, TeambitionIssueStage]> = [];
    const names: Record<string, string> = {};
    const seen = new Set<string>();
    for (const row of rows) {
      const statusId = row.statusId.trim();
      if (!statusId || /\s/.test(statusId) || statusId.length > 200 || seen.has(statusId)) {
        setError(w(
          '状态 ID 不能为空、包含空白或重复。',
          'Status IDs cannot be empty, contain whitespace, or be duplicated.',
        ));
        return null;
      }
      seen.add(statusId);
      entries.push([statusId, row.stage]);
      const statusName = statusNames[statusId] ?? localStatusNames[statusId] ?? row.statusName;
      if (statusName.trim()) names[statusId] = statusName.trim();
    }
    return { statusMap: Object.fromEntries(entries), names };
  }

  function openReview() {
    if (!view?.project_id || pending) return;
    setError('');
    const draft = validateDraft();
    if (!draft) return;
    if (adoptSharedOnly) {
      setReview({
        projectId: view.project_id,
        baseRevision: view.revision,
        baseMap: draft.statusMap,
        statusMap: { ...view.status_map },
        statusNames: draft.names,
        requestId: '',
        migrationDraft: true,
        adoptShared: true,
      });
      setReviewError('');
      setReviewErrorCode('');
      return;
    }
    if (view.published && sameStageMap(view.status_map, draft.statusMap)) {
      setError(w('没有可发布的变更。', 'There are no changes to publish.'));
      return;
    }
    setReview({
      projectId: view.project_id,
      baseRevision: view.revision,
      baseMap: view.published ? { ...view.status_map } : {},
      statusMap: draft.statusMap,
      statusNames: draft.names,
      requestId: `mapping-web-${globalThis.crypto.randomUUID()}`,
      migrationDraft: !view.published,
      adoptShared: false,
    });
    setReviewError('');
    setReviewErrorCode('');
  }

  async function publish() {
    if (!review || pending) return;
    const currentReview = review;
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending('publish');
    setReviewError('');
    setReviewErrorCode('');
    let accepted = false;
    try {
      await teambitionStatusMappingApi.publish(teamId, {
        expected_revision: currentReview.baseRevision,
        request_id: currentReview.requestId,
        status_map: currentReview.statusMap,
      }, {
        projectId: currentReview.projectId,
        previousRevision: currentReview.baseRevision,
      }, controller.signal);
      accepted = true;
      const result = await readCurrent(teamId, controller.signal);
      if (
        result.mapping.project_id !== currentReview.projectId ||
        !result.mapping.published ||
        result.mapping.revision <= currentReview.baseRevision
      ) {
        throw new Error('Teambition publication reread did not return the new shared mapping');
      }
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      setView(result.mapping);
      setInvalidDefaults(inactiveDefaults(result.defaults));
      setLocalStatusNames((current) => ({ ...current, ...currentReview.statusNames }));
      setNeedsReconciliation(false);
      setEditing(false);
      setAdoptSharedOnly(false);
      setRows([]);
      setReview(null);
      let publicationNotice: { type: 'success' | 'warning'; text: string } = {
        type: 'success',
        text: w(
          `共享状态映射已发布并重新读取。当前版本 ${result.mapping.revision}，请求编号 ${currentReview.requestId}。`,
          `The shared status mapping was published and reread. Active revision ${result.mapping.revision}, request ${currentReview.requestId}.`,
        ),
      };
      if (onPublished) {
        try {
          await onPublished(result);
        } catch (callbackError) {
          publicationNotice = {
            type: 'warning' as const,
            text: w(
              `共享映射已发布并重新读取，但页面默认值刷新失败：${getErrorMessage(callbackError)}`,
              `The shared mapping was published and reread, but refreshing this page's defaults failed: ${getErrorMessage(callbackError)}`,
            ),
          };
        }
      }
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setNotice(publicationNotice);
      }
    } catch (requestError) {
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      if (accepted) {
        setNeedsReconciliation(true);
        setEditing(false);
        setRows([]);
        setReview(null);
        setNotice({
          type: 'warning',
          text: w(
            `服务端已接受发布请求 ${currentReview.requestId}，但重新读取失败。当前展示仍是此前已核实的规则，请点击刷新核对生效结果，不要重复发布。`,
            `The server accepted request ${currentReview.requestId}, but rereading failed. The previous verified rule remains visible. Refresh to reconcile the active result instead of publishing again.`,
          ),
        });
      } else {
        if (errorCode(requestError) === 'TB_STATUS_MAPPING_CHANGED' && currentReview.migrationDraft) {
          setAdoptSharedOnly(true);
        }
        setReviewError(mappingErrorText(requestError, zh));
        setReviewErrorCode(errorCode(requestError));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  function adoptPublishedMapping() {
    setReview(null);
    setReviewError('');
    setReviewErrorCode('');
    setEditing(false);
    setRows([]);
    setAdoptSharedOnly(false);
    setNotice({
      type: 'success',
      text: w(
        '已重新核对差异并采用其他团队发布的共享映射，旧迁移草稿未覆盖共享规则。',
        'The differences were reviewed and the other team’s published mapping is active. The old migration draft did not overwrite it.',
      ),
    });
  }

  if (!view && pending === 'load' && !error) {
    return <p role="status" className="_memory-task-source-muted">{w('正在读取共享状态映射…', 'Reading the shared status mapping…')}</p>;
  }
  if (!view) {
    return error ? <Alert type="error">{error}</Alert> : null;
  }
  if (!view.configured) return null;

  const canEdit = view.can_manage && view.management_source === 'page' && !needsReconciliation;
  const mappedStages = new Set(Object.values(view.status_map));
  const missingStages = STATUS_MAPPING_STAGES.filter((stage) => !mappedStages.has(stage));
  const publicationState = view.published
    ? w('已发布', 'Published')
    : view.management_source === 'deployment'
      ? w('部署配置', 'Deployment managed')
      : w('未发布', 'Unpublished');
  const changes = review ? mapChanges(review) : [];
  const displayedStatusMap = mappingForReview(view);
  const displayedStatusNames = { ...localStatusNames, ...statusNames };
  const namesLoading = statusNamesState === 'loading';
  const loadingStatusName = w('读取中…', 'Loading…');
  const unavailableStatusName = w('名称未获取', 'Name unavailable');
  const displayStatusName = createStatusDisplayNameForState(
    statusNamesState,
    displayedStatusNames,
    loadingStatusName,
    unavailableStatusName,
    [
      ...Object.keys(displayedStatusMap),
      ...(invalidDefaults.flatMap((stage) => [
        ...stage.candidates,
        ...(stage.default_status_id ? [stage.default_status_id] : []),
      ])),
    ],
  );
  const statusNameOptions = Object.entries(displayedStatusNames)
    .sort(([, left], [, right]) => left.localeCompare(right, zh ? 'zh-CN' : 'en-US'))
    .map(([statusId]) => ({
      value: statusId,
      text: displayStatusName(statusId),
      tooltip: statusId,
    }));

  return (
    <section
      id="shared-status-mapping"
      className="_memory-status-mapping"
      aria-labelledby="status-mapping-title"
      tabIndex={-1}
    >
      <div className="_memory-status-mapping-heading">
        <div>
          <div className="_memory-status-mapping-titleline">
            <h3 id="status-mapping-title">{w('共享状态映射', 'Shared status mapping')}</h3>
            <span className="_memory-status-mapping-state" data-state={view.published ? 'published' : 'unpublished'}>
              {publicationState}
            </span>
          </div>
          <p>{w(
            '同一实例、组织和项目下的关联团队共用状态解释。多个 TB 状态可映射到同一 Memhub 阶段。',
            'Linked teams in the same instance, organization and project share these stage meanings. Multiple Teambition statuses can map to one Memhub stage.',
          )}</p>
        </div>
        <Button
          type="text"
          className="_memory-status-mapping-refresh"
          disabled={pending !== null || editing}
          onClick={() => void load(false, false, needsReconciliation)}
          title={w('重新读取共享映射', 'Reread shared mapping')}
          aria-label={w('重新读取共享映射', 'Reread shared mapping')}
        >
          <RefreshCw size={16} className={pending === 'load' ? 'is-spinning' : undefined} />
        </Button>
      </div>

      <dl className="_memory-status-mapping-scope">
        <div>
          <dt>{w('项目 ID', 'Project ID')}</dt>
          <dd><code>{view.project_id ?? w('未指定', 'Not specified')}</code></dd>
        </div>
        <div>
          <dt>{w('共享版本', 'Shared revision')}</dt>
          <dd>{view.revision}</dd>
        </div>
        <div>
          <dt>{w('作用范围', 'Scope')}</dt>
          <dd>{w('本实例内当前项目的全部关联团队', 'Every team linked to this project in this instance')}</dd>
        </div>
      </dl>

      {error && <Alert type="error">{error}</Alert>}
      {notice && <Alert type={notice.type}>{notice.text}</Alert>}
      {needsReconciliation && (
        <Button disabled={pending !== null} onClick={() => void load(false, false, true)}>
          <RefreshCw size={15} />{w('重新读取发布结果', 'Reread publication result')}
        </Button>
      )}
      {!view.can_manage && (
        <Alert type="info">{w(
          '你可以查看共享状态映射，但不能修改。发布要求同一人兼具有效团队管理权限和可核验的 TB 项目管理权限。',
          'You can view the shared status mapping, but cannot modify it. Publication requires one person to have active team management and verifiable Teambition project management permissions.',
        )}</Alert>
      )}
      {view.management_source === 'deployment' && (
        <Alert type="info">{w(
          '此处展示部署配置中的映射。页面发布只适用于已完成管理权迁移的团队，不会覆盖部署配置。',
          'This is the deployment-managed mapping. Page publication is available only after management migration and does not overwrite deployment configuration.',
        )}</Alert>
      )}
      {view.can_manage && view.management_source === 'page' && !editing && (
        <p className="_memory-status-mapping-permission">
          {w(
            '发布时由服务端按实际工作流核对状态 ID，并重新核验团队与 TB 项目管理权限。无法证明管理权限时会拒绝发布。',
            'Publication verifies status IDs against the actual workflow and rechecks team and Teambition project management on the server. Publication is rejected when management cannot be proven.',
          )}
        </p>
      )}

      {!view.published && view.management_source === 'page' && (
        <Alert type="warning">
          <strong>{w('共享映射尚未发布。', 'No shared mapping has been published.')}</strong>
          <span>{w(
            '依赖这些阶段的领取或回写将被阻止；原始查询、绑定和评论仍可用。',
            'Claims or write-backs that depend on these stages are blocked. Raw queries, binding and comments remain available.',
          )}</span>
        </Alert>
      )}
      {missingStages.length > 0 && (
        <div className="_memory-status-mapping-missing">
          <strong>{`${w('未映射阶段：', 'Unmapped stages: ')}${missingStages.map((stage) => stageName(stage)).join(w('、', ', '))}`}</strong>
          {view.published && (
            <span>{w(
              '依赖这些阶段的领取或回写将被阻止；原始查询、绑定和评论仍可用。',
              'Claims or write-backs that depend on these stages are blocked. Raw queries, binding and comments remain available.',
            )}</span>
          )}
        </div>
      )}
      {guideStage && missingStages.includes(guideStage) && canEdit && (
        <Alert type="info" data-testid="status-mapping-stage-guide">
          {w(
            `请编辑映射，将真实 TB 状态归入「${stageName(guideStage)}」，核对后手动发布。`,
            `Edit the mapping and assign an actual Teambition status to ${stageName(guideStage)}, then review and publish it manually.`,
          )}
        </Alert>
      )}
      <p className="_memory-status-mapping-dependency">
        {w(
          '依赖判定：只有已完成的前置任务解除阻塞，已取消不按已完成解除前置阻塞。',
          'Dependencies: only completed prerequisites unblock work. A cancelled prerequisite does not count as completed.',
        )}
      </p>
      {invalidDefaults.map((stage) => (
        <Alert type="warning" key={stage.stage}>
          <span title={stage.default_status_id ?? undefined}>
            {w(
              view.can_manage
                ? `${stageName(stage.stage)}默认状态 ${displayStatusName(stage.default_status_id ?? '')} 已失效，请重新设置。`
                : `${stageName(stage.stage)}默认状态 ${displayStatusName(stage.default_status_id ?? '')} 已失效，请联系团队所有者或管理员重新设置。`,
              view.can_manage
                ? `The ${stageName(stage.stage)} default ${displayStatusName(stage.default_status_id ?? '')} is inactive. Set it again.`
                : `The ${stageName(stage.stage)} default ${displayStatusName(stage.default_status_id ?? '')} is inactive. Contact a team owner or administrator to set it again.`,
            )}
          </span>
        </Alert>
      ))}

      {!editing ? (
        <>
          <div className="_memory-status-mapping-list" aria-label={w('共享状态映射列表', 'Shared status mapping list')}>
            <div className="_memory-status-mapping-list-header" aria-hidden="true">
              <span>{w('状态名称 / ID', 'Status name / ID')}</span>
              <span>{w('Memhub 阶段', 'Memhub stage')}</span>
            </div>
            {Object.entries(displayedStatusMap).map(([statusId, stage]) => {
              return (
                <div className="_memory-status-mapping-row" data-status-id={statusId} key={statusId}>
                  <div className="_memory-status-mapping-status">
                    <span className="_memory-status-mapping-status-name" title={statusId}>
                      {displayStatusName(statusId)}
                    </span>
                  </div>
                  <span className="_memory-status-mapping-stage">{stageName(stage)}</span>
                </div>
              );
            })}
            {Object.keys(displayedStatusMap).length === 0 && (
              <p className="_memory-status-mapping-empty">{w('暂无已生效的状态映射。', 'There are no active status mappings.')}</p>
            )}
          </div>
          {canEdit && (
            <div className="_memory-status-mapping-actions">
              <Button disabled={pending !== null} data-testid="edit-status-mapping" onClick={startEdit}>
                <Pencil size={15} />{w('编辑映射', 'Edit mapping')}
              </Button>
            </div>
          )}
        </>
      ) : (
        <div className="_memory-status-mapping-editor">
          <p className="_memory-status-mapping-editor-note">{w(
            '状态 ID 必须来自实际工作流。名称仅用于本页核对，不会代替 ID 提交。',
            'Status IDs must come from the actual workflow. Names are display labels for review and are never submitted in place of IDs.',
          )}</p>
          <div className="_memory-status-mapping-edit-list">
            {rows.map((row, index) => (
              <div className="_memory-status-mapping-edit-row" key={row.key}>
                <div className="_memory-status-mapping-edit-status">
                  <Select
                    type="native"
                    size="full"
                    value={displayedStatusNames[row.statusId] ? row.statusId : ''}
                    disabled={pending !== null || namesLoading}
                    options={statusNameOptions}
                    aria-label={w(`状态 ${index + 1} 名称`, `Status ${index + 1} name`)}
                    placeholder={namesLoading
                      ? w('正在读取状态名称…', 'Loading status names…')
                      : statusNameOptions.length > 0
                        ? w('按名称选择状态', 'Choose a status by name')
                        : w('名称未获取，请输入 ID', 'Names unavailable; enter an ID')}
                    ref={(element) => {
                      if (element) {
                        element.title = displayedStatusNames[row.statusId] ? row.statusId : '';
                      }
                    }}
                    data-testid={`mapping-status-name-${index + 1}`}
                    onChange={(statusId) => updateRow(row.key, {
                      statusId,
                      statusName: displayedStatusNames[statusId] ?? '',
                    })}
                  />
                  <Input
                    size="full"
                    value={row.statusId}
                    disabled={pending !== null}
                    aria-label={w(`状态 ${index + 1} ID`, `Status ${index + 1} ID`)}
                    placeholder={w('名称未获取时输入真实状态 ID', 'Enter an actual status ID when its name is unavailable')}
                    title={row.statusId || undefined}
                    data-testid={`mapping-status-id-${index + 1}`}
                    onChange={(value) => updateRow(row.key, {
                      statusId: value,
                      statusName: displayedStatusNames[value.trim()] ?? '',
                    })}
                  />
                  {row.statusId.trim() && !displayedStatusNames[row.statusId.trim()] && (
                    <Input
                      size="full"
                      value={row.statusName}
                      disabled={pending !== null}
                      aria-label={w(
                        `状态 ${index + 1} 名称备注`,
                        `Status ${index + 1} name note`,
                      )}
                      placeholder={w('未知名称备注（仅本页核对）', 'Unknown name note for this page only')}
                      maxLength={200}
                      data-testid={`mapping-status-name-note-${index + 1}`}
                      onChange={(value) => updateRow(row.key, { statusName: value })}
                    />
                  )}
                </div>
                <Select
                  type="native"
                  size="full"
                  value={row.stage}
                  disabled={pending !== null}
                  options={STATUS_MAPPING_STAGES.map((stage) => ({ value: stage, text: stageName(stage) }))}
                  aria-label={w(
                    `状态 ${row.statusId || index + 1} 阶段`,
                    `Status ${row.statusId || index + 1} stage`,
                  )}
                  onChange={(stage) => updateRow(row.key, { stage: stage as TeambitionIssueStage })}
                />
                <Button
                  type="text"
                  disabled={pending !== null}
                  aria-label={w(`删除状态 ${row.statusId || index + 1}`, `Remove status ${row.statusId || index + 1}`)}
                  title={w('删除此状态', 'Remove this status')}
                  onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}
                >
                  <Trash2 size={16} />
                </Button>
              </div>
            ))}
          </div>
          <div className="_memory-status-mapping-actions">
            <Button disabled={pending !== null} onClick={() => setRows((current) => [
              ...current,
              { key: nextRowKey.current++, statusId: '', statusName: '', stage: 'todo' },
            ])}>
              <Plus size={15} />{w('添加状态', 'Add status')}
            </Button>
            <span className="_memory-status-mapping-action-spacer" />
            <Button disabled={pending !== null} onClick={cancelEdit}>
              <X size={15} />{w('取消编辑', 'Cancel editing')}
            </Button>
            <Button type="primary" disabled={pending !== null} onClick={openReview}>
              <Check size={15} />{adoptSharedOnly
                ? w('核对差异并采用共享映射', 'Review differences and adopt the shared mapping')
                : view.published
                  ? w('核对变化并发布', 'Review changes and publish')
                  : w('核对草稿并发布', 'Review draft and publish')}
            </Button>
          </div>
        </div>
      )}

      {review && (
        <Modal
          visible
          caption={w('核对共享状态映射变更', 'Review shared status mapping changes')}
          className="tb-status-mapping-modal"
          style={{
            position: 'fixed',
            left: '50%',
            top: '50%',
            transform: 'translate(-50%, -50%)',
            width: 'min(680px, calc(100vw - 32px))',
            maxHeight: 'calc(100vh - 32px)',
            overflow: 'visible',
          }}
          size="100%"
          onClose={() => {
            if (pending) return;
            setReview(null);
            setReviewError('');
            setReviewErrorCode('');
          }}
          disableEscape={pending !== null}
        >
          <Modal.Body>
            <div className="tb-status-mapping-review">
              <Alert type="warning">{review.adoptShared ? w(
                '其他团队已先发布共享映射。本次只核对旧迁移草稿与现有规则的差异并采用现有共享映射，不会再次提交旧草稿。',
                'Another team published the shared mapping first. This review only adopts the active shared mapping and never resubmits the old migration draft.',
              ) : w(
                '发布会改变本实例内当前项目的全部关联团队对阶段的判断。服务端将核验实际工作流状态 ID，以及你同时具备的团队和 TB 项目管理权限。',
                'Publication changes stage interpretation for every team linked to this project in this instance. The server verifies actual workflow status IDs and your team and Teambition project management permissions.',
              )}</Alert>
              <p className="tb-status-mapping-review-revision">
                {w(
                  `基于版本 ${review.baseRevision} · 项目 ${review.projectId}`,
                  `Based on revision ${review.baseRevision} · Project ${review.projectId}`,
                )}
              </p>
              {reviewError && <Alert type="error">{reviewError}</Alert>}
              <ul className="tb-status-mapping-review-list">
                {changes.map((change) => (
                  <li key={change.statusId}>
                    <div>
                      <span title={change.statusId}>
                        {createStatusDisplayNameForState(
                          statusNamesState,
                          { ...displayedStatusNames, ...review.statusNames },
                          loadingStatusName,
                          unavailableStatusName,
                          Object.keys(review.statusMap),
                        )(change.statusId)}
                      </span>
                      <code title={change.statusId}>{change.statusId}</code>
                    </div>
                    <span>{`${stageName(change.before)} → ${stageName(change.after)}`}</span>
                  </li>
                ))}
              </ul>
            </div>
          </Modal.Body>
          <Modal.Footer>
            {reviewErrorCode === 'TB_STATUS_MAPPING_CHANGED' && (
              <Button disabled={pending !== null} onClick={() => void load(true, true)}>
                <RefreshCw size={15} />{adoptSharedOnly
                  ? w('读取最新映射并重看差异', 'Read the latest mapping and review differences')
                  : w('读取最新映射并保留草稿', 'Read latest mapping and keep draft')}
              </Button>
            )}
            <Button
              disabled={pending !== null}
              onClick={() => {
                setReview(null);
                setReviewError('');
                setReviewErrorCode('');
              }}
            >
              <X size={15} />{w('返回编辑', 'Back to editing')}
            </Button>
            <Button
              type="primary"
              loading={pending === 'publish'}
              disabled={pending !== null}
              onClick={() => {
                if (review.adoptShared) adoptPublishedMapping();
                else void publish();
              }}
            >
              <Check size={15} />{review.adoptShared
                ? w('确认采用现有共享映射', 'Confirm the existing shared mapping')
                : w('确认发布共享映射', 'Confirm shared mapping publication')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}
    </section>
  );
}

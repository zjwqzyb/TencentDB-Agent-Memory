import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Copy, Drawer, Select } from 'tea-component';
import { ChevronLeft, ChevronRight, Copy as CopyIcon, ListChecks, RefreshCw } from 'lucide-react';
import { ApiError } from '@/lib/api/base';
import {
  teambitionConnectionApi,
  type TeambitionIssueStage,
  type TeambitionIssueView,
  type TeambitionProject,
} from './teambition-connection-api';
import { tbCriteriaProgress } from '../utils/tb-criteria';
import TeambitionIssueDetail from './TeambitionIssueDetail';

export interface TeambitionAgentOption {
  id: string;
  name: string;
}

type PendingAction = 'projects' | 'tasks' | null;

const PAGE_SIZE = 20;

function requestErrorText(error: unknown, zh: boolean): string {
  if (error instanceof ApiError) {
    const code = String(error.code ?? '').toUpperCase();
    if (
      error.status === 409 ||
      code.includes('STALE') ||
      code.includes('DETAIL_CHANGED') ||
      code.includes('TASK_UNAVAILABLE')
    ) {
      return zh
        ? 'TB 任务已更新或不再可用，请刷新任务列表后重试。'
        : 'The Teambition task changed or is unavailable. Refresh the task list and retry.';
    }
    if (error.status === 401 || error.status === 403) {
      return zh
        ? '个人授权或本人 Agent 关联校验未通过，请检查连接和所选 Agent 后重试。'
        : 'Personal authorization or the Agent link check failed. Check the connection and selected Agent, then retry.';
    }
  }
  return error instanceof Error ? error.message : String(error);
}

function updatedLabel(value: string, zh: boolean): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(zh ? 'zh-CN' : 'en-US');
}

function stageName(stage: TeambitionIssueStage, zh: boolean): string {
  const label = zh
    ? {
        backlog: '待规划',
        todo: '待开发',
        in_progress: '开发中',
        in_review: '待验收',
        done: '已完成',
        cancelled: '已取消',
      }[stage]
    : stage.replaceAll('_', ' ');
  return label;
}

function teambitionStageLabel(task: TeambitionIssueView, zh: boolean): string {
  const prefix = zh ? 'TB 状态' : 'Teambition status';
  if (task.trace_source === 'local' || task.teambition_enabled === false) {
    return `${prefix} · ${zh ? '未读取' : 'Not read'}`;
  }
  if (task.external.mapped_stage === undefined) {
    return `${prefix} · ${zh ? '服务未提供' : 'Not provided by server'}`;
  }
  if (task.external.mapped_stage === null) {
    return `${prefix} · ${zh ? '未映射' : 'Unmapped'}`;
  }
  return `${prefix} · ${stageName(task.external.mapped_stage, zh)}`;
}

function workItemStageLabel(task: TeambitionIssueView, zh: boolean): string {
  const prefix = zh ? '工作项' : 'Work item';
  return task.work_item
    ? `${prefix} · ${stageName(task.work_item.stage, zh)}`
    : `${prefix} · ${zh ? '未登记' : 'Not registered'}`;
}

export default function TeambitionTaskBrowser({
  teamId,
  agents,
  defaultProjectId,
}: {
  teamId: string;
  agents: TeambitionAgentOption[];
  defaultProjectId?: string;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const w = useCallback((cn: string, en: string) => (zh ? cn : en), [zh]);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState('');
  const [projects, setProjects] = useState<TeambitionProject[]>([]);
  const [projectId, setProjectId] = useState('');
  const [tasks, setTasks] = useState<TeambitionIssueView[]>([]);
  const [currentPage, setCurrentPage] = useState(0);
  const [pageTokens, setPageTokens] = useState<string[]>(['']);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [agentId, setAgentId] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const beginRequest = useCallback((action: Exclude<PendingAction, null>) => {
    const sequence = ++requestSequence.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending(action);
    setError('');
    setCopyFailed(false);
    return { sequence, controller };
  }, []);

  const loadProjects = useCallback(async () => {
    const { sequence, controller } = beginRequest('projects');
    setProjects([]);
    setProjectId('');
    setSelectedTaskId(null);
    setCurrentPage(0);
    setPageTokens(['']);
    setNextPageToken(null);
    setTasks([]);
    try {
      const result = await teambitionConnectionApi.projects(teamId, controller.signal);
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      setProjects(result);
      const expectedProjectId = defaultProjectId?.trim();
      if (!expectedProjectId) return;
      if (!result.some((project) => project.id === expectedProjectId)) {
        setError(
          w(
            '团队默认 TB 项目不在当前个人授权范围内，请检查授权或联系团队管理员。',
            'The team default Teambition project is outside your authorized scope. Check your authorization or contact a team administrator.',
          ),
        );
        return;
      }
      setProjectId(expectedProjectId);
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setProjects([]);
        setError(requestErrorText(requestError, zhRef.current));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }, [beginRequest, defaultProjectId, teamId, w]);

  useEffect(() => {
    void loadProjects();
    return () => {
      requestSequence.current += 1;
      activeRequest.current?.abort();
    };
  }, [loadProjects]);

  useEffect(() => {
    if (agentId && !agents.some((agent) => agent.id === agentId)) {
      requestSequence.current += 1;
      activeRequest.current?.abort();
      setPending(null);
      setSelectedTaskId(null);
      setAgentId('');
      setTasks([]);
      setNextPageToken(null);
    }
  }, [agentId, agents]);

  async function loadTasks(
    selectedProjectId: string,
    selectedAgentId: string,
    pageToken: string,
    targetPage: number,
    tokenHistory: string[],
  ) {
    if (!selectedAgentId) {
      setTasks([]);
      setNextPageToken(null);
      return;
    }
    const { sequence, controller } = beginRequest('tasks');
    setTasks([]);
    setNextPageToken(null);
    try {
      const result = await teambitionConnectionApi.listIssues(
        teamId,
        selectedAgentId,
        {
          project_id: selectedProjectId,
          page_size: PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        controller.signal,
      );
      if (sequence !== requestSequence.current || controller.signal.aborted) return;
      setTasks(result.items);
      setCurrentPage(targetPage);
      setPageTokens(tokenHistory);
      if (result.nextPageToken && tokenHistory.includes(result.nextPageToken)) {
        setNextPageToken(null);
        setError(
          w(
            'TB 返回了重复的分页令牌，已停止继续翻页。请重新查询该项目。',
            'Teambition returned a repeated page token. Further paging is stopped. Query this project again.',
          ),
        );
      } else {
        setNextPageToken(result.nextPageToken);
      }
    } catch (requestError) {
      if (sequence === requestSequence.current && !controller.signal.aborted) {
        setError(requestErrorText(requestError, zh));
      }
    } finally {
      if (sequence === requestSequence.current && !controller.signal.aborted) setPending(null);
    }
  }

  function selectProject(nextProjectId: string) {
    if (pending || !nextProjectId || nextProjectId === projectId) return;
    setProjectId(nextProjectId);
    setSelectedTaskId(null);
    setCurrentPage(0);
    setPageTokens(['']);
    setTasks([]);
    setNextPageToken(null);
    if (agentId) void loadTasks(nextProjectId, agentId, '', 0, ['']);
  }

  function selectAgent(nextAgentId: string) {
    setAgentId(nextAgentId);
    setSelectedTaskId(null);
    setError('');
    setCopyFailed(false);
    setCurrentPage(0);
    setPageTokens(['']);
    setTasks([]);
    setNextPageToken(null);
    if (projectId && nextAgentId) void loadTasks(projectId, nextAgentId, '', 0, ['']);
  }

  const selectedTask = tasks.find((task) => task.task_id === selectedTaskId);

  return (
    <div className="_memory-workbench-teambition-browser">
      <div className="_memory-workbench-teambition-filters">
        <div className="_memory-workbench-teambition-field">
          <span className="_memory-workbench-teambition-label">
            {w('TB 项目', 'Teambition project')}
          </span>
          <Select
            size="full"
            searchable
            value={projectId}
            onChange={selectProject}
            disabled={pending !== null || projects.length === 0}
            placeholder={w('选择项目', 'Select a project')}
            aria-label={w('选择 Teambition 项目', 'Select Teambition project')}
            options={projects.map((project) => ({
              value: project.id,
              text: project.name || project.id,
            }))}
          />
        </div>
        <div className="_memory-workbench-teambition-field">
          <span className="_memory-workbench-teambition-label">{w('本人 Agent', 'My Agent')}</span>
          <Select
            size="full"
            value={agentId}
            onChange={selectAgent}
            disabled={pending !== null || agents.length === 0}
            placeholder={w('选择活动 Agent', 'Select an active Agent')}
            aria-label={w('选择本人活动 Agent', 'Select my active Agent')}
            options={agents.map((agent) => ({
              value: agent.id,
              text: `${agent.name} (${agent.id})`,
            }))}
          />
        </div>
      </div>

      {error && <Alert type="error">{error}</Alert>}
      {copyFailed && (
        <Alert type="error">
          {w('复制失败，请手动复制任务 ID。', 'Copy failed. Copy the task ID manually.')}
        </Alert>
      )}
      {!pending && !error && projects.length === 0 && (
        <p className="_memory-workbench-teambition-empty">
          {w('当前授权范围内没有可选项目。', 'No projects are available in the authorized scope.')}
        </p>
      )}
      {pending === 'projects' && (
        <p className="_memory-workbench-teambition-empty" role="status">
          {w('正在读取 TB 项目…', 'Loading Teambition projects…')}
        </p>
      )}
      {!pending && projects.length > 0 && agents.length === 0 && (
        <Alert type="warning">
          {w(
            '当前团队中没有属于你和处于活动状态的 Agent，暂时无法读取任务。',
            'This team has no active Agent owned by you, so tasks cannot be loaded yet.',
          )}
        </Alert>
      )}

      {projectId && (
        <div className="_memory-workbench-teambition-tasks">
          <div className="_memory-workbench-teambition-tasks-head">
            <h3>{w('TB 任务', 'Teambition tasks')}</h3>
            <span>{w('实时查询', 'Live query')}</span>
            <Button
              type="text"
              className="_memory-workbench-teambition-refresh"
              disabled={pending !== null}
              onClick={() =>
                void loadTasks(
                  projectId,
                  agentId,
                  pageTokens[currentPage] ?? '',
                  currentPage,
                  pageTokens.slice(0, currentPage + 1),
                )
              }
              title={w('刷新当前页', 'Refresh current page')}
              aria-label={w('刷新 TB 任务当前页', 'Refresh current Teambition task page')}
            >
              <RefreshCw size={15} className={pending === 'tasks' ? 'is-spinning' : undefined} />
            </Button>
          </div>

          {pending === 'tasks' && (
            <p className="_memory-workbench-teambition-empty" role="status">
              {w('正在读取 TB 任务…', 'Loading Teambition tasks…')}
            </p>
          )}
          {!pending && projectId && !agentId && (
            <p className="_memory-workbench-teambition-empty">
              {w('请选择本人 Agent 后读取任务。', 'Select one of your Agents to load tasks.')}
            </p>
          )}
          {!pending && agentId && tasks.length === 0 && !error && (
            <p className="_memory-workbench-teambition-empty">
              {w('本页没有 TB 任务。', 'This page has no Teambition tasks.')}
            </p>
          )}
          {tasks.length > 0 && (
            <ul className="_memory-workbench-teambition-task-list">
              {tasks.map((task) => {
                const hasLiveTeambitionState =
                  task.trace_source !== 'local' && task.teambition_enabled !== false;
                const teambitionDone =
                  hasLiveTeambitionState &&
                  (task.external.is_done || task.external.mapped_stage === 'done');
                const agentAcceptanceDone = task.issue.acceptance.filter(
                  (item) => item.done,
                ).length;
                const descriptionProgress = tbCriteriaProgress(task.description);
                const agentStatus = task.claim
                  ? w(`领取：${task.claim.agent_id}`, `Claimed by ${task.claim.agent_id}`)
                  : task.acceptance
                    ? w('Agent 验收已提交', 'Agent acceptance submitted')
                    : teambitionDone
                      ? null
                      : task.ready
                        ? w('Agent 可领取', 'Ready for Agent')
                        : w('尚未领取', 'Not claimed');

                return (
                  <li
                    key={task.task_id}
                    className="_memory-workbench-teambition-task-row"
                    data-task-id={task.task_id}
                  >
                    <div className="_memory-workbench-teambition-task-info">
                      <button
                        type="button"
                        className="_memory-workbench-teambition-task-title"
                        disabled={!agentId || pending !== null}
                        onClick={() => setSelectedTaskId(task.task_id)}
                      >
                        {task.title || task.external.external_id}
                      </button>
                      <span className="_memory-workbench-teambition-task-meta">
                        {task.external.external_id} · {w('更新于', 'Updated')}{' '}
                        {updatedLabel(task.external.updated, zh)}
                      </span>
                      <span className="_memory-workbench-teambition-task-execution">
                        <span
                          className={`issue-stage${
                            task.external.mapped_stage &&
                            task.trace_source !== 'local' &&
                            task.teambition_enabled !== false
                              ? ` issue-stage--${task.external.mapped_stage}`
                              : ''
                          }`}
                        >
                          {teambitionStageLabel(task, zh)}
                        </span>
                        {(!teambitionDone || task.work_item) && (
                          <span
                            className={`issue-stage${
                              task.work_item ? ` issue-stage--${task.work_item.stage}` : ''
                            }`}
                          >
                            {workItemStageLabel(task, zh)}
                          </span>
                        )}
                        {agentStatus && <span>{agentStatus}</span>}
                        {task.issue.acceptance.length > 0 ? (
                          <span>
                            {w('Agent 验收', 'Agent acceptance')} {agentAcceptanceDone}/
                            {task.issue.acceptance.length}
                          </span>
                        ) : descriptionProgress.total > 0 ? (
                          <span>
                            {w('TB 描述验收', 'TB description acceptance')}{' '}
                            {descriptionProgress.done}/{descriptionProgress.total}
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <div className="_memory-workbench-teambition-task-actions">
                      <Copy
                        text={task.external.external_id}
                        tips={(copied) =>
                          copied
                            ? w('已复制 TB 任务 ID', 'Teambition task ID copied')
                            : w('复制 TB 任务 ID', 'Copy Teambition task ID')
                        }
                        onCopy={(_text, { result }) => setCopyFailed(!result)}
                      >
                        <Button
                          type="text"
                          title={w('复制 TB 任务 ID', 'Copy Teambition task ID')}
                          aria-label={w(
                            `复制 TB 任务 ID ${task.external.external_id}`,
                            `Copy Teambition task ID ${task.external.external_id}`,
                          )}
                        >
                          <CopyIcon size={15} />
                        </Button>
                      </Copy>
                      <Button
                        disabled={!agentId || pending !== null}
                        onClick={() => setSelectedTaskId(task.task_id)}
                      >
                        <ListChecks size={15} /> {w('执行详情', 'Execution')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="_memory-workbench-teambition-pagination">
            <Button
              type="text"
              disabled={pending !== null || currentPage === 0}
              onClick={() => {
                const targetPage = currentPage - 1;
                if (targetPage < 0) return;
                void loadTasks(
                  projectId,
                  agentId,
                  pageTokens[targetPage] ?? '',
                  targetPage,
                  pageTokens.slice(0, currentPage),
                );
              }}
            >
              <ChevronLeft size={15} /> {w('上一页', 'Previous')}
            </Button>
            <span>{w(`第 ${currentPage + 1} 页`, `Page ${currentPage + 1}`)}</span>
            <Button
              type="text"
              disabled={pending !== null || !nextPageToken}
              onClick={() => {
                if (!nextPageToken) return;
                const targetPage = currentPage + 1;
                void loadTasks(projectId, agentId, nextPageToken, targetPage, [
                  ...pageTokens.slice(0, targetPage),
                  nextPageToken,
                ]);
              }}
            >
              {w('下一页', 'Next')} <ChevronRight size={15} />
            </Button>
          </div>
        </div>
      )}

      <Drawer
        style={{ width: 'min(1040px, 100vw)', maxWidth: '100vw' }}
        visible={!!selectedTaskId && !!agentId}
        title={w('TB 执行详情', 'Teambition execution details')}
        size="l"
        onClose={() => setSelectedTaskId(null)}
        destroyOnClose
      >
        {selectedTaskId && agentId && (
          <TeambitionIssueDetail
            key={`${selectedTaskId}-${agentId}`}
            teamId={teamId}
            taskId={selectedTaskId}
            agentId={agentId}
            agents={agents}
            projectId={selectedTask?.external.project_id}
            externalId={selectedTask?.external.external_id}
            onSelectTask={setSelectedTaskId}
          />
        )}
      </Drawer>
    </div>
  );
}

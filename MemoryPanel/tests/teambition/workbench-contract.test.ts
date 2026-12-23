import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldShowNativeTaskWorkbench } from '../../web/src/pages/WorkbenchPage/utils/workbench-utils.js';
import {
  isTeambitionInternalTaskId,
  safeTeambitionTaskUrl,
  teambitionAdminApi,
  teambitionActivationApi,
  teambitionConnectionApi,
  teambitionStatusDefaultsApi,
} from '../../web/src/pages/WorkbenchPage/components/teambition-connection-api.js';
import {
  DEFAULT_UPDATED,
  ORG,
  PROJECT,
  TEAM,
  createTeambitionHarness,
  type TeambitionHarness,
} from './harness.js';

const harnesses: TeambitionHarness[] = [];
const STATUS_SCOPE = {
  teamId: TEAM,
  organizationId: ORG,
  projectIds: [PROJECT],
  statusMap: { start: 'todo', done: 'done', cancelled: 'cancelled' },
};

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  for (const harness of harnesses.splice(0)) harness.dispose();
});

function usePanelFetch(
  harness: TeambitionHarness,
  onResponse?: (response: Response) => void,
): Array<Record<string, unknown>> {
  const requests: Array<Record<string, unknown>> = [];
  localStorage.setItem(
    'tdai-panel.session',
    JSON.stringify({ instanceId: 'instance-a', userKey: 'key-a' }),
  );
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      if (typeof init?.body === 'string') {
        requests.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      const response = await harness.app.request(
        new Request(new URL(raw, 'http://panel.local'), init),
      );
      onResponse?.(response);
      return response;
    },
  );
  return requests;
}

describe('Teambition workbench frontend contract', () => {
  it('keeps native tasks for unconfigured teams and legacy teams without a default project', () => {
    expect(
      shouldShowNativeTaskWorkbench({
        configured: true,
        connected: false,
        default_project_id: PROJECT,
      }),
    ).toBe(false);
    expect(
      shouldShowNativeTaskWorkbench({
        configured: true,
        connected: true,
        default_project_id: `  ${PROJECT}  `,
      }),
    ).toBe(false);
    expect(
      shouldShowNativeTaskWorkbench({
        configured: true,
        connected: true,
        default_project_id: '   ',
      }),
    ).toBe(false);
    expect(shouldShowNativeTaskWorkbench({ configured: true, connected: true })).toBe(true);
    expect(shouldShowNativeTaskWorkbench({ configured: true, connected: false })).toBe(true);
    expect(shouldShowNativeTaskWorkbench({ configured: false, connected: false })).toBe(true);
    expect(
      shouldShowNativeTaskWorkbench({
        configured: false,
        connected: false,
        default_project_id: PROJECT,
      }),
    ).toBe(false);
    expect(shouldShowNativeTaskWorkbench(null)).toBe(false);
  });

  it('rejects inconsistent or blank task source status fields', async () => {
    localStorage.setItem(
      'tdai-panel.session',
      JSON.stringify({ instanceId: 'instance-a', userKey: 'key-a' }),
    );
    const invalidStatuses = [
      { configured: true, connected: false, default_project_id: '   ' },
      { configured: false, connected: false, default_project_id: PROJECT },
      { configured: false, connected: true },
    ];
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { team_id?: string };
      expect(body.team_id).toBe(TEAM);
      const status = invalidStatuses.shift();
      return new Response(JSON.stringify({ code: 0, message: 'ok', data: status }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    for (let index = 0; index < 3; index += 1) {
      await expect(teambitionConnectionApi.status(TEAM)).rejects.toThrow(
        'Invalid Teambition',
      );
    }
  });

  it('accepts only valid internal IDs and credential-free HTTPS source links', () => {
    expect(isTeambitionInternalTaskId('task-tb-0123456789abcdef0123456789abcdef')).toBe(true);
    expect(isTeambitionInternalTaskId('task-native-1')).toBe(false);
    expect(isTeambitionInternalTaskId('task-tb-0123456789abcdef0123456789abcdeg')).toBe(false);

    expect(safeTeambitionTaskUrl('https://tb.example/project/a/task/1')).toBe(
      'https://tb.example/project/a/task/1',
    );
    expect(safeTeambitionTaskUrl('javascript:alert(1)')).toBeNull();
    expect(safeTeambitionTaskUrl('data:text/html,unsafe')).toBeNull();
    expect(safeTeambitionTaskUrl('http://tb.example/task/1')).toBeNull();
    expect(safeTeambitionTaskUrl('https://user:secret@tb.example/task/1')).toBeNull();
    expect(safeTeambitionTaskUrl('/task/1')).toBeNull();
  });

  it('verifies, confirms and cancels a candidate without changing the active task source', async () => {
    const harness = createTeambitionHarness({ scopes: [] });
    harnesses.push(harness);
    harness.projects.set(PROJECT, {
      name: '业务设计工作台',
      isArchived: false,
      isSuspended: false,
    });
    let cookie = '';
    const requests = usePanelFetch(harness, (response) => {
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0] ?? '';
    });

    await expect(teambitionAdminApi.status(TEAM)).resolves.toMatchObject({
      configured: false,
      connected: false,
      oauth_available: true,
      can_manage: true,
      management_source: 'none',
      default_project_id: null,
      candidate: null,
    });
    const pending = await teambitionAdminApi.start(TEAM, {
      project: `https://www.teambition.com/project/${PROJECT}`,
      organization_id: ORG,
    });
    expect(pending).toMatchObject({
      candidate_id: expect.any(String),
      version: 1,
      status: 'authorization_pending',
      expires_at: expect.any(String),
    });
    expect(pending).not.toHaveProperty('browserToken');
    const authorizationUrl = new URL(pending.authorization_url);
    expect(authorizationUrl.origin).toBe('https://account.teambition.com');
    expect(authorizationUrl.searchParams.get('scope')).not.toContain('task:write');

    const callback = await harness.callback({
      url: authorizationUrl,
      cookie,
      setCookie: cookie,
      state: authorizationUrl.searchParams.get('state') ?? '',
      code: 'a',
      teamId: TEAM,
      candidateId: pending.candidate_id,
      version: pending.version,
    });
    expect(callback.headers.get('location')).toBe(
      `/#/?teambition=candidate&candidate_id=${pending.candidate_id}&outcome=validated`,
    );

    const validated = await teambitionAdminApi.status(TEAM);
    expect(validated).toMatchObject({
      configured: false,
      connected: false,
      candidate: {
        candidate_id: pending.candidate_id,
        version: 1,
        status: 'validated',
        project: {
          id: PROJECT,
          organization_id: ORG,
          name: '业务设计工作台',
          unique_id_prefix: 'P',
        },
      },
    });
    const confirmed = await teambitionAdminApi.confirm(TEAM, {
      candidate_id: pending.candidate_id,
      version: pending.version,
    });
    expect(confirmed.status).toBe('confirmed');
    expect(requests.at(-1)).toEqual({
      team_id: TEAM,
      candidate_id: pending.candidate_id,
      version: pending.version,
    });
    await expect(teambitionConnectionApi.status(TEAM)).resolves.toEqual({
      configured: false,
      connected: false,
    });

    const cancelled = await teambitionAdminApi.cancel(TEAM, {
      candidate_id: pending.candidate_id,
      version: pending.version,
    });
    expect(cancelled).toMatchObject({ status: 'cancelled', project: null });
    await expect(teambitionAdminApi.status(TEAM)).resolves.toMatchObject({
      configured: false,
      candidate: { status: 'cancelled' },
    });
    await expect(teambitionConnectionApi.status(TEAM)).resolves.toEqual({
      configured: false,
      connected: false,
    });
  });

  it('lets a team manage its own default writeback status within the shared mapping', async () => {
    const harness = createTeambitionHarness({
      scopes: [{
        ...STATUS_SCOPE,
        statusMap: { dev: 'in_progress', joint: 'in_progress', done: 'done' },
      }],
    });
    harnesses.push(harness);
    const requests = usePanelFetch(harness);

    const initial = await teambitionStatusDefaultsApi.view(TEAM);
    expect(initial).toMatchObject({
      configured: true,
      can_manage: true,
      project_id: PROJECT,
    });
    expect(initial.stages.map((stage) => stage.stage)).toEqual([
      'backlog',
      'todo',
      'in_progress',
      'in_review',
      'done',
      'cancelled',
    ]);
    expect(initial.stages.find((stage) => stage.stage === 'in_progress')).toEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint'],
      default_status_id: null,
      default_effective: false,
      resolution: 'ambiguous',
    });

    const updated = await teambitionStatusDefaultsApi.set(TEAM, {
      stage: 'in_progress',
      status_id: 'joint',
    });
    expect(requests.at(-1)).toEqual({
      team_id: TEAM,
      stage: 'in_progress',
      status_id: 'joint',
    });
    expect(updated.stages.find((stage) => stage.stage === 'in_progress')).toEqual({
      stage: 'in_progress',
      candidates: ['dev', 'joint'],
      default_status_id: 'joint',
      default_effective: true,
      resolution: 'team_default',
    });

    const cleared = await teambitionStatusDefaultsApi.clear(TEAM, { stage: 'in_progress' });
    expect(requests.at(-1)).toEqual({ team_id: TEAM, stage: 'in_progress' });
    expect(cleared.stages.find((stage) => stage.stage === 'in_progress')).toMatchObject({
      default_status_id: null,
      default_effective: false,
      resolution: 'ambiguous',
    });
  });

  it('sends an explicit status only for one task update and preserves the team default', async () => {
    const harness = createTeambitionHarness({
      writeEnabled: true,
      scopes: [{
        ...STATUS_SCOPE,
        statusMap: { start: 'todo', dev: 'in_progress', joint: 'in_progress', done: 'done' },
      }],
    });
    harnesses.push(harness);
    await harness.callback(await harness.start('a'));
    const created = await harness.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Single writeback target',
      issue: { stage: 'todo' },
      request_id: 'web2-create-status-target',
    });
    expect(created.response.status).toBe(200);
    const prepared = await harness.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: created.body.data!.task_id,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Explicit status is used once', done: false }],
      },
      request_id: 'web2-prepare-status-target',
    });
    expect(prepared.response.status).toBe(200);
    const task = prepared.body.data!;
    const requests = usePanelFetch(harness);
    await teambitionStatusDefaultsApi.set(TEAM, {
      stage: 'in_progress',
      status_id: 'dev',
    });

    const updated = await teambitionConnectionApi.updateIssue(TEAM, 'agent-a', {
      task_id: task.task_id,
      expected_revision: task.work_item!.revision,
      updated: task.external.updated,
      request_id: 'web2-explicit-status-target',
      issue: { stage: 'in_progress', status_id: 'joint' },
    });

    expect(requests.at(-1)).toEqual({
      operation: 'update',
      team_id: TEAM,
      agent_id: 'agent-a',
      task_id: task.task_id,
      expected_revision: task.work_item!.revision,
      teambition: { updated: task.external.updated },
      request_id: 'web2-explicit-status-target',
      issue: { stage: 'in_progress', status_id: 'joint' },
    });
    expect(updated.external.tfs_id).toBe('joint');
    expect(updated.work_item).toMatchObject({ stage: 'in_progress' });
    const defaults = await teambitionStatusDefaultsApi.view(TEAM);
    expect(defaults.stages.find((stage) => stage.stage === 'in_progress')).toMatchObject({
      default_status_id: 'dev',
      default_effective: true,
    });
  });

  it('reads list rows and execution details by external identity without creating bindings', async () => {
    const harness = createTeambitionHarness({
      scopes: [{ ...STATUS_SCOPE, defaultProjectId: PROJECT }],
    });
    harnesses.push(harness);
    await harness.callback(await harness.start('a'));
    const requests = usePanelFetch(harness);
    const bindingCount = () =>
      existsSync(harness.bindingPath)
        ? (JSON.parse(readFileSync(harness.bindingPath, 'utf8')) as { bindings: unknown[] })
            .bindings.length
        : 0;

    const listed = await teambitionConnectionApi.listIssues(TEAM, 'agent-a', {
      project_id: PROJECT,
      page_size: 20,
    });
    expect(listed.items).toHaveLength(1);
    expect(bindingCount()).toBe(0);

    const task = listed.items[0]!;
    const detail = await teambitionConnectionApi.getIssue(
      TEAM,
      'agent-a',
      task.task_id,
      undefined,
      {
        project_id: task.external.project_id,
        external_id: task.external.external_id,
      },
    );
    expect(detail).toMatchObject({
      task_id: task.task_id,
      external: { project_id: PROJECT, external_id: 'task-tb-a' },
      title: 'Task for tb-a',
    });
    expect(requests.at(-1)).toEqual({
      operation: 'get',
      agent_id: 'agent-a',
      team_id: TEAM,
      project_id: PROJECT,
      external_id: 'task-tb-a',
    });
    expect(bindingCount()).toBe(0);
  });

  it('uses the unified issue endpoint and reads only the caller trace after disable', async () => {
    const harness = createTeambitionHarness({
      scopes: [STATUS_SCOPE],
      taskUrlTemplate: 'https://tb.example/project/{project_id}/task/{external_id}',
    });
    harnesses.push(harness);
    await harness.callback(await harness.start('a'));
    harness.setTaskStatus('task-tb-a', { tfsId: 'start' });
    const requests = usePanelFetch(harness);

    const bound = await harness.post('bind', 'a', {
      agent_id: 'agent-a',
      project_id: PROJECT,
      external_id: 'task-tb-a',
      updated: DEFAULT_UPDATED,
    });
    expect(bound.response.status).toBe(200);
    const taskId = bound.body.data!.task_id as string;

    const prepared = await harness.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: taskId,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Workbench shows evidence', done: false }],
      },
      request_id: 'workbench-prepare',
    });
    expect(prepared.response.status).toBe(200);
    const claimed = await harness.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: prepared.body.data!.work_item!.revision,
      request_id: 'workbench-claim',
    });
    expect(claimed.response.status).toBe(200);
    const completed = await harness.post('issue', 'a', {
      operation: 'complete',
      agent_id: 'agent-a',
      task_id: taskId,
      expected_revision: claimed.body.data!.work_item!.revision,
      issue: {
        acceptance: [{ text: 'Workbench shows evidence', done: true }],
        evidence: 'local evidence, never a Teambition comment body',
      },
      request_id: 'workbench-complete',
    });
    expect(completed.response.status).toBe(200);
    expect(completed.body.data!.acceptance).toMatchObject({
      writeback: { state: 'disabled' },
    });
    const context = await harness.post('context', 'a', {
      agent_id: 'agent-a',
      task_id: taskId,
      session_id: 'session-workbench',
    });
    expect(context.response.status).toBe(200);

    const listed = await teambitionConnectionApi.listIssues(TEAM, 'agent-a', {
      project_id: PROJECT,
      page_size: 20,
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      task_id: taskId,
      title: 'Task for tb-a',
      claim: null,
      acceptance: { writeback: { state: 'disabled' } },
      external: { url: `https://tb.example/project/${PROJECT}/task/task-tb-a` },
    });
    expect(requests.at(-1)).toMatchObject({
      operation: 'list',
      team_id: TEAM,
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      page_size: 20,
    });

    const detail = await teambitionConnectionApi.getIssue(TEAM, 'agent-a', taskId);
    expect(detail.trace.sessions).toEqual([
      expect.objectContaining({ session_id: 'session-workbench' }),
    ]);
    expect(detail.trace.acceptances[0]).toMatchObject({
      evidence: 'local evidence, never a Teambition comment body',
    });

    harness.restart({ enabled: false });
    const trace = await teambitionConnectionApi.trace(TEAM, 'agent-a', taskId);
    expect(trace).toMatchObject({
      trace_source: 'local',
      teambition_enabled: false,
      title: '',
      description: '',
      acceptance: { writeback: { state: 'disabled' } },
    });
    expect(trace.trace.acceptances[0]?.evidence).toContain('local evidence');
    await expect(teambitionConnectionApi.trace(TEAM, 'agent-b', taskId)).rejects.toMatchObject({
      rawMessage: 'TB_AGENT_NOT_OWNED',
    });
  });

  it('releases the caller claim with the latest revision without completing the task', async () => {
    const harness = createTeambitionHarness({
      writeEnabled: true,
      scopes: [{ ...STATUS_SCOPE, defaultProjectId: PROJECT }],
    });
    harnesses.push(harness);
    await harness.callback(await harness.start('a'));
    const created = await harness.post('issue', 'a', {
      operation: 'create',
      agent_id: 'agent-a',
      teambition: { project_id: PROJECT },
      title: 'Release from the workbench',
      issue: { stage: 'todo' },
      request_id: 'web2-create-release',
    });
    expect(created.response.status).toBe(200);
    const prepared = await harness.post('issue', 'a', {
      operation: 'prepare',
      agent_id: 'agent-a',
      task_id: created.body.data!.task_id,
      issue: {
        kind: 'enhancement',
        triage: 'ready-for-agent',
        stage: 'todo',
        acceptance: [{ text: 'Release keeps the task open', done: false }],
      },
      request_id: 'web2-prepare-release',
    });
    expect(prepared.response.status).toBe(200);
    const claimed = await harness.post('issue', 'a', {
      operation: 'claim',
      agent_id: 'agent-a',
      task_id: created.body.data!.task_id,
      expected_revision: prepared.body.data!.work_item!.revision,
      request_id: 'web2-claim-release',
    });
    expect(claimed.response.status).toBe(200);
    const task = claimed.body.data!;
    const requests = usePanelFetch(harness);

    const released = await teambitionConnectionApi.releaseIssue(TEAM, 'agent-a', {
      task_id: task.task_id,
      expected_revision: task.work_item!.revision,
      request_id: 'web2-self-release',
    });

    expect(requests.at(-1)).toEqual({
      operation: 'release',
      team_id: TEAM,
      agent_id: 'agent-a',
      task_id: task.task_id,
      expected_revision: task.work_item!.revision,
      request_id: 'web2-self-release',
    });
    expect(released.claim).toBeNull();
    expect(released.work_item).toMatchObject({
      stage: 'todo',
      revision: task.work_item!.revision + 1,
    });
    expect(released.external.is_done).toBe(false);
  });

  it('previews and activates a confirmed candidate with the expected configuration revision', async () => {
    localStorage.setItem(
      'tdai-panel.session',
      JSON.stringify({ instanceId: 'instance-a', userKey: 'key-a' }),
    );
    const requests: Array<Record<string, unknown>> = [];
    const preview = {
      configuration_revision: 0,
      management_source: 'none',
      project: {
        id: PROJECT,
        organization_id: ORG,
        name: '业务设计工作台',
        unique_id_prefix: 'P',
      },
      default_project_id: PROJECT,
      status_map: { doing: 'in_progress' },
      native_tasks: {
        total: 2,
        claimed: [{
          task_id: 'task-1',
          title: '进行中的原生任务',
          stage: 'in_progress',
          assignee_agent_id: 'agent-a',
          session_ids: ['session-1'],
        }],
        unclaimed_bound: [{
          task_id: 'task-2',
          title: '只有历史绑定的任务',
          stage: 'todo',
          assignee_agent_id: null,
          session_ids: ['session-2'],
        }],
        participation_associations: 0,
      },
      sessions: {
        total: 2,
        items: [
          { task_id: 'task-1', agent_id: 'agent-a', user_id: 'usr-a', session_id: 'session-1' },
          { task_id: 'task-2', agent_id: 'agent-a', user_id: 'usr-a', session_id: 'session-2' },
        ],
      },
      impact: {
        native_task_entry: 'hidden',
        native_task_writes: 'rejected',
        default_project_id: PROJECT,
        allowed_project_ids: [PROJECT],
        history: 'preserved',
        member_authorization: 'each_member_separately',
      },
    };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      const activating = String(input).endsWith('/admin/activation/activate');
      const data = activating
        ? {
            configuration_revision: 1,
            management_source: 'page',
            previous_revision: 0,
            project: { id: PROJECT, organization_id: ORG },
            default_project_id: PROJECT,
            allowed_project_ids: [PROJECT],
            audit: {
              request_id: 'activation-request-1',
              action: 'activate',
              result: 'applied',
              before_revision: 0,
              after_revision: 1,
            },
          }
        : preview;
      return new Response(JSON.stringify({ code: 0, message: 'ok', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const expected = { project_id: PROJECT, organization_id: ORG };
    const previewed = await teambitionActivationApi.preview(
      TEAM,
      { candidate_id: 'candidate-1', version: 1 },
      expected,
    );
    expect(previewed.native_tasks.claimed).toHaveLength(1);
    expect(previewed.native_tasks.unclaimed_bound[0]?.assignee_agent_id).toBeNull();

    const activated = await teambitionActivationApi.activate(
      TEAM,
      { candidate_id: 'candidate-1', version: 1, expected_revision: 0 },
      expected,
    );
    expect(activated).toMatchObject({
      configuration_revision: 1,
      previous_revision: 0,
      default_project_id: PROJECT,
      audit: { request_id: 'activation-request-1', result: 'applied' },
    });
    expect(requests).toEqual([
      { team_id: TEAM, candidate_id: 'candidate-1', version: 1 },
      { team_id: TEAM, candidate_id: 'candidate-1', version: 1, expected_revision: 0 },
    ]);
  });
});

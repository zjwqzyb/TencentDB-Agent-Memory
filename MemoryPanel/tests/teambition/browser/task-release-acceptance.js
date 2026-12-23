async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5173';
  const taskId = 'task-tb-0123456789abcdef0123456789abcdef';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const user = {
    user_id: 'usr-a',
    auth_provider: 'local',
    external_id: 'usr-a',
    username: 'local-user-a',
    display_name: 'Release Admin',
    status: 'active',
    created_at: '2026-12-23T00:00:00.000Z',
    updated_at: '2026-12-23T00:00:00.000Z',
    user_type: 'user',
  };
  const team = {
    team_id: 'team-a',
    name: 'Isolated Release QA',
    description: 'Browser-only claim release fixture.',
    owner_user_id: user.user_id,
    status: 'active',
    created_at: user.created_at,
    updated_at: user.updated_at,
    metadata_json: '{}',
  };
  const agents = ['agent-a', 'agent-b'].map((id, index) => ({
    agent_id: id,
    team_id: team.team_id,
    owner_user_id: user.user_id,
    status: 'active',
    name: `Agent ${index === 0 ? 'A' : 'B'}`,
  }));
  const state = {
    canManage: true,
    claimAgentId: 'agent-a',
    revision: 1,
    releaseFailure: false,
    holdRelease: false,
    releaseStarted: null,
    releaseGate: null,
    releases: [],
    claimHistory: [{
      agent_id: 'agent-a',
      state: 'claimed',
      at: '2026-12-23T01:00:00.000Z',
    }],
  };
  const issueView = () => ({
    task_id: taskId,
    team_id: team.team_id,
    title: 'Release handoff',
    description: 'Isolated release acceptance task.',
    status: 'open',
    source_type: 'external',
    updated_at: '2026-12-23T01:00:00.000Z',
    external: {
      provider: 'teambition',
      project_id: 'project-a',
      external_id: 'tb-release-1',
      updated: '2026-12-23T01:00:00.000Z',
      tfs_id: 'start',
      mapped_stage: 'todo',
      is_done: false,
      is_archived: false,
      url: null,
      link_state: 'verified',
    },
    work_item: {
      kind: 'enhancement',
      triage: 'ready-for-agent',
      stage: 'todo',
      acceptance: [],
      revision: state.revision,
    },
    issue: {
      kind: 'enhancement',
      stage: 'todo',
      triage: 'ready-for-agent',
      acceptance: [],
      evidence: '',
      revision: state.revision,
      comments: [],
    },
    children: [],
    progress: { done: 0, cancelled: 0, total: 0 },
    ready: state.claimAgentId === null,
    readiness: {
      ready: state.claimAgentId === null,
      reasons: state.claimAgentId === null ? [] : ['already_claimed'],
      basis: 'status_map',
    },
    claim: state.claimAgentId === null ? null : {
      agent_id: state.claimAgentId,
      state: 'claimed',
      claimed_at: '2026-12-23T01:00:00.000Z',
      updated_at: '2026-12-23T01:00:00.000Z',
    },
    acceptance: null,
    trace: {
      bound_at: [],
      sessions: [],
      claims: state.claimHistory,
      acceptances: [],
      operations: [],
    },
    attachments: { local: [], remote: [] },
    warnings: [],
    remote_changed: false,
    write: { enabled: true },
  });
  const managementStatus = () => ({
    configured: true,
    connected: true,
    oauth_available: true,
    can_manage: state.canManage,
    management_source: 'deployment',
    default_project_id: 'project-a',
    candidate: null,
  });
  const fulfillJson = (route, data, status = 200) => route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify({
      code: status === 200 ? 0 : status,
      message: status === 200 ? 'ok' : data.message,
      request_id: 'tb64-release-web-qa',
      data: status === 200 ? data : (data.data ?? null),
    }),
  });

  await context.route('**/__qa/release', async (route) => {
    Object.assign(state, route.request().postDataJSON());
    await fulfillJson(route, { ok: true });
  });
  await context.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.method() === 'POST' ? request.postDataJSON() : {};
    if (path.endsWith('/meta/instances')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instances: [{
            instance_id: 'instance-a',
            name: 'Isolated QA',
            gateway_endpoint: 'http://127.0.0.1',
          }],
          capabilities: { analyticsEnabled: false },
        }),
      });
      return;
    }
    if (path.endsWith('/meta/auth/verify')) {
      await fulfillJson(route, { valid: true, user });
      return;
    }
    if (path.endsWith('/meta/team/list')) {
      await fulfillJson(route, { items: [team], total: 1 });
      return;
    }
    if (path.endsWith('/meta/team/get')) {
      await fulfillJson(route, team);
      return;
    }
    if (path.endsWith('/meta/team-member/list')) {
      await fulfillJson(route, {
        items: [{
          id: 'member-a',
          team_id: team.team_id,
          user_id: user.user_id,
          role: state.canManage ? 'admin' : 'member',
          joined_at: user.created_at,
          status: 'active',
          username: user.display_name,
        }],
        total: 1,
      });
      return;
    }
    if (path.endsWith('/meta/agent/list')) {
      await fulfillJson(route, { items: agents, total: agents.length });
      return;
    }
    if (path.endsWith('/meta/user/get')) {
      await fulfillJson(route, user);
      return;
    }
    if (path.endsWith('/meta/config/user/get')) {
      await fulfillJson(route, { items: [] });
      return;
    }
    if (path.endsWith('/teambition/admin/status')) {
      await fulfillJson(route, managementStatus());
      return;
    }
    if (path.endsWith('/teambition/status')) {
      await fulfillJson(route, {
        configured: true,
        connected: true,
        default_project_id: 'project-a',
      });
      return;
    }
    if (path.endsWith('/teambition/projects')) {
      await fulfillJson(route, { items: [{ id: 'project-a', name: 'Release Project' }] });
      return;
    }
    if (path.endsWith('/teambition/issue')) {
      if (body.operation === 'get') {
        await fulfillJson(route, issueView());
        return;
      }
      if (body.operation === 'list') {
        await fulfillJson(route, { items: [issueView()], nextPageToken: null });
        return;
      }
      if (body.operation === 'release') {
        const requestRecord = { ...body };
        state.releases.push(requestRecord);
        check(body.agent_id === 'agent-a' || body.agent_id === 'agent-b', 'release uses the selected own Agent');
        check(body.task_id === taskId, 'release targets the open task');
        check(body.expected_revision === state.revision, 'release uses the latest work item revision');
        check(typeof body.request_id === 'string' && body.request_id.length > 0, 'release has a request ID');
        if (state.holdRelease) {
          state.holdRelease = false;
          state.releaseStarted?.();
          await new Promise((resolve) => {
            state.releaseGate = resolve;
          });
          await fulfillJson(route, {
            message: 'TB_WRITE_INDETERMINATE',
            data: {},
          }, 409);
          return;
        }
        if (state.releaseFailure) {
          await fulfillJson(route, {
            message: 'TB_RELEASE_FORBIDDEN',
            data: { reason: 'not_claimant_or_manager' },
          }, 403);
          return;
        }
        const claimant = state.claimAgentId;
        check(claimant !== null, 'release requires an active claim');
        const selfRelease = claimant === body.agent_id;
        if (selfRelease) {
          check(!Object.hasOwn(body, 'reason'), 'self release omits the reason field');
        } else {
          check(state.canManage, 'forced release requires a current manager');
          check(typeof body.reason === 'string' && body.reason.trim().length > 0, 'forced release includes a reason');
        }
        const release = {
          user_id: user.user_id,
          agent_id: body.agent_id,
          role: selfRelease ? 'claimant' : 'admin',
          ...(selfRelease ? {} : { reason: body.reason }),
          request_id: body.request_id,
        };
        state.claimHistory = state.claimHistory.map((entry, index) => index === state.claimHistory.length - 1
          ? { ...entry, state: 'released', release }
          : entry);
        state.claimAgentId = null;
        state.revision += 1;
        await fulfillJson(route, issueView());
        return;
      }
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 404, message: `unsupported QA route: ${path}`, data: null }),
    });
  });

  const updateFixture = async (patch) => {
    await page.evaluate(async (value) => {
      await fetch('/__qa/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    }, patch);
  };
  const openTask = async (agentId) => {
    const target = `${base}/#/?task_id=${taskId}&agent_id=${agentId}`;
    if (page.url() === target) await page.reload();
    else await page.goto(target);
    await page.getByRole('heading', { name: 'Release handoff', exact: true }).waitFor();
  };

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/api/v1/meta/instances`);
  await page.evaluate(({ sessionUser }) => {
    localStorage.setItem('tdai-panel.session', JSON.stringify({
      instanceId: 'instance-a',
      instanceName: 'Isolated QA',
      userKey: 'key-a',
      user: sessionUser,
    }));
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-a');
    localStorage.setItem('tdai-panel.onboarded.usr-a', '1');
  }, { sessionUser: user });

  await openTask('agent-b');
  await page.getByRole('button', { name: '强制释放领取', exact: true }).click();
  await page.getByText('只结束 Memhub 当前领取，不完成或取消 TB 任务，历史领取记录保留。', { exact: true }).waitFor();
  const forcedConfirm = page.getByRole('button', { name: '确认强制释放', exact: true });
  check(await forcedConfirm.isDisabled(), 'forced release starts disabled without a reason');
  check(await page.getByText('请填写强制释放原因', { exact: true }).isVisible(), 'disabled reason is next to the action');
  await page.getByLabel('强制释放原因', { exact: true }).fill('原领取者已离职，交接给其他 Agent');
  check(await forcedConfirm.isEnabled(), 'reason enables forced release');
  const desktopDialog = await page.locator('.tb-release-modal').boundingBox();
  const desktopReason = await page.getByLabel('强制释放原因', { exact: true }).boundingBox();
  check(desktopDialog && Math.abs(desktopDialog.x + desktopDialog.width / 2 - 720) < 1, 'release modal is horizontally centered on desktop');
  check(desktopDialog && desktopReason && desktopReason.width >= desktopDialog.width - 60, 'reason input fills the desktop content width');
  await page.screenshot({
    path: 'output/playwright/tb64/release-force-confirm-desktop.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'release confirmation fits a narrow viewport');
  const mobileDialog = await page.locator('.tb-release-modal').boundingBox();
  const mobileReason = await page.getByLabel('强制释放原因', { exact: true }).boundingBox();
  const mobileConfirm = await forcedConfirm.boundingBox();
  check(mobileDialog && Math.abs(mobileDialog.x - 16) < 1 && Math.abs(mobileDialog.x + mobileDialog.width - 374) < 1, 'release modal has 16px margins on each side');
  check(mobileDialog && mobileReason && mobileReason.width >= mobileDialog.width - 60, 'reason input fills the narrow content width');
  check(mobileDialog && mobileConfirm && mobileConfirm.y >= mobileDialog.y && mobileConfirm.y + mobileConfirm.height <= mobileDialog.y + mobileDialog.height + 1, `mobile action stays inside the dialog: ${JSON.stringify({ mobileDialog, mobileConfirm })}`);
  await page.screenshot({
    path: 'output/playwright/tb64/release-force-confirm-mobile.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await updateFixture({ releaseFailure: true });
  await forcedConfirm.click();
  await page.getByText('当前身份不能释放该领取', { exact: true }).waitFor();
  check(state.claimAgentId === 'agent-a' && state.revision === 1, 'rejected forced release preserves the active claim');
  await updateFixture({ releaseFailure: false });
  await forcedConfirm.click();
  await page.getByText('领取已释放，TB 任务完成状态未改变。', { exact: true }).waitFor();
  check(state.releases.length === 2, 'failed and successful attempts are both recorded by the fixture');
  check(state.releases[0].request_id === state.releases[1].request_id, 'retrying the same confirmation reuses its request ID');
  check(state.claimAgentId === null && state.revision === 2, 'forced release clears only the claim and advances the revision');
  check(await page.getByText('原领取者已离职，交接给其他 Agent', { exact: true }).isVisible(), 'release history shows the audited reason');

  await updateFixture({
    canManage: false,
    claimAgentId: 'agent-a',
    revision: 3,
    releases: [],
    claimHistory: [{ agent_id: 'agent-a', state: 'claimed', at: '2026-12-23T02:00:00.000Z' }],
  });
  await openTask('agent-a');
  check(await page.getByRole('button', { name: '强制释放领取', exact: true }).count() === 0, 'claimant does not see the manager-only action');
  await page.getByRole('button', { name: '释放我的领取', exact: true }).click();
  await page.getByRole('heading', { name: '释放我的领取', exact: true }).waitFor();
  await page.getByText('只结束 Memhub 当前领取，不完成或取消 TB 任务，历史领取记录保留。', { exact: true }).waitFor();
  check(await page.getByLabel('强制释放原因', { exact: true }).count() === 0, 'self release has no manager reason field');
  await page.screenshot({
    path: 'output/playwright/tb64/release-self-confirm-desktop.png',
    animations: 'disabled',
  });
  await page.getByRole('button', { name: '确认释放领取', exact: true }).click();
  await page.getByText('领取已释放，TB 任务完成状态未改变。', { exact: true }).waitFor();
  check(state.claimAgentId === null && state.revision === 4, 'self release preserves the task stage and clears the claim');

  await updateFixture({
    claimAgentId: 'agent-a',
    revision: 5,
    releases: [],
    claimHistory: [{ agent_id: 'agent-a', state: 'claimed', at: '2026-12-23T03:00:00.000Z' }],
  });
  await openTask('agent-b');
  await page.getByText('只有原领取者或领取方团队所有者、管理员可以释放。', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '释放我的领取', exact: true }).count() === 0, 'member cannot release another Agent claim');
  check(await page.getByRole('button', { name: '强制释放领取', exact: true }).count() === 0, 'member cannot force release');

  await updateFixture({
    canManage: true,
    claimAgentId: 'agent-a',
    revision: 7,
    releaseFailure: false,
    holdRelease: true,
    releases: [],
    claimHistory: [{ agent_id: 'agent-a', state: 'claimed', at: '2026-12-23T04:00:00.000Z' }],
  });
  let notifyReleaseStarted;
  const releaseStarted = new Promise((resolve) => {
    notifyReleaseStarted = resolve;
  });
  state.releaseStarted = notifyReleaseStarted;
  await openTask('agent-b');
  await page.getByRole('button', { name: '强制释放领取', exact: true }).click();
  await page.getByLabel('强制释放原因', { exact: true }).fill('释放中刷新回归');
  await page.getByRole('button', { name: '确认强制释放', exact: true }).click();
  await releaseStarted;
  await page.getByRole('button', { name: '刷新 TB 执行详情', exact: true }).evaluate((button) => button.click());
  await page.getByRole('heading', { name: 'Release handoff', exact: true }).waitFor();
  const refreshedRelease = page.getByRole('button', { name: '强制释放领取', exact: true });
  await refreshedRelease.waitFor();
  check(await refreshedRelease.isEnabled(), 'refresh during release clears pending and enables the new snapshot');
  check(typeof state.releaseGate === 'function', 'held release is still in flight during refresh');
  state.releaseGate();
  await page.waitForTimeout(0);
  check(await refreshedRelease.isEnabled(), 'the aborted request finally handler cannot disable the refreshed action');

  return {
    checks,
    fixture: 'real React execution drawer with isolated Panel API and two own Agents',
    screenshots: [
      'output/playwright/tb64/release-force-confirm-desktop.png',
      'output/playwright/tb64/release-force-confirm-mobile.png',
      'output/playwright/tb64/release-self-confirm-desktop.png',
    ],
  };
}

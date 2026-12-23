async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5173';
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
    display_name: 'Local Admin',
    status: 'active',
    created_at: '2026-12-22T00:00:00.000Z',
    updated_at: '2026-12-22T00:00:00.000Z',
    user_type: 'user',
  };
  const team = {
    team_id: 'team-a',
    name: 'Isolated Task Source QA',
    description: 'Browser-only candidate verification fixture.',
    owner_user_id: user.user_id,
    status: 'active',
    created_at: user.created_at,
    updated_at: user.updated_at,
    metadata_json: '{}',
  };
  const state = {
    canManage: true,
    oauthAvailable: true,
    configured: false,
    connected: false,
    candidate: null,
    confirmations: 0,
    cancellations: 0,
    managementSource: 'none',
    defaultProjectId: null,
    defaultStatusId: null,
    defaultChanges: 0,
  };
  const candidateView = () => state.candidate;
  const managementStatus = () => ({
    configured: state.configured,
    connected: state.connected,
    oauth_available: state.oauthAvailable,
    can_manage: state.canManage,
    management_source: state.managementSource,
    default_project_id: state.defaultProjectId,
    candidate: state.canManage ? candidateView() : null,
  });
  const statusDefaults = () => ({
    configured: state.configured,
    can_manage: state.canManage,
    project_id: state.configured ? state.defaultProjectId : null,
    stages: [
      ['backlog', []],
      ['todo', ['start']],
      ['in_progress', ['dev', 'joint']],
      ['in_review', []],
      ['done', ['done']],
      ['cancelled', ['cancelled']],
    ].map(([stage, candidates]) => ({
      stage,
      candidates,
      default_status_id: stage === 'in_progress' ? state.defaultStatusId : null,
      default_effective: stage === 'in_progress' && candidates.includes(state.defaultStatusId),
      resolution:
        stage === 'in_progress' && candidates.includes(state.defaultStatusId)
          ? 'team_default'
          : candidates.length === 1
            ? 'unique_candidate'
            : candidates.length
              ? 'ambiguous'
              : 'unmapped',
    })),
  });
  const fulfillJson = (route, data, headers) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers,
    body: JSON.stringify({ code: 0, message: 'ok', request_id: 'tb64-web-qa', data }),
  });

  await context.route('**/__qa/task-source', async (route) => {
    Object.assign(state, route.request().postDataJSON());
    await fulfillJson(route, managementStatus());
  });
  await context.route('https://account.teambition.com/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><body>Isolated OAuth interception</body></html>',
    });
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
          role: 'admin',
          joined_at: user.created_at,
          status: 'active',
          username: user.display_name,
        }],
        total: 1,
      });
      return;
    }
    if (path.endsWith('/meta/agent/list')) {
      await fulfillJson(route, { items: [], total: 0 });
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
    if (path.endsWith('/teambition/admin/candidates')) {
      check(body.project === 'project-a', 'candidate starts from an explicit project ID');
      check(body.organization_id === 'org-a', 'candidate includes the requested organization');
      state.candidate = {
        candidate_id: 'candidate-qa',
        version: 1,
        status: 'authorization_pending',
        project: null,
        requested_organization_id: 'org-a',
        created_at: '2026-12-22T06:00:00.000Z',
        expires_at: '2026-12-22T06:05:00.000Z',
        validated_at: null,
        failure: null,
      };
      await fulfillJson(route, {
        candidate_id: 'candidate-qa',
        version: 1,
        status: 'authorization_pending',
        authorization_url: 'https://account.teambition.com/oauth2/mcp/authorize?response_type=code&state=qa-state&scope=task%3Aread',
        expires_at: state.candidate.expires_at,
      }, {
        'set-cookie': 'tb_qa_browser=isolated; Path=/; HttpOnly; SameSite=Lax',
      });
      return;
    }
    if (path.endsWith('/teambition/callback')) {
      const url = new URL(request.url());
      check(url.searchParams.get('state') === 'qa-state', 'callback uses the initiated state');
      state.candidate = {
        ...state.candidate,
        status: 'validated',
        project: {
          id: 'project-a',
          organization_id: 'org-a',
          name: '业务设计工作台',
          unique_id_prefix: 'P',
        },
        validated_at: '2026-12-22T06:01:00.000Z',
      };
      await route.fulfill({
        status: 302,
        headers: {
          location: '/#/?teambition=candidate&candidate_id=candidate-qa&outcome=validated',
        },
        body: '',
      });
      return;
    }
    if (path.endsWith('/teambition/admin/candidates/confirm')) {
      check(body.candidate_id === 'candidate-qa' && body.version === 1, 'confirmation uses candidate version');
      state.confirmations += 1;
      state.candidate = { ...state.candidate, status: 'confirmed' };
      await fulfillJson(route, state.candidate);
      return;
    }
    if (path.endsWith('/teambition/admin/candidates/cancel')) {
      check(body.candidate_id === 'candidate-qa' && body.version === 1, 'cancellation uses candidate version');
      state.cancellations += 1;
      state.candidate = { ...state.candidate, status: 'cancelled', project: null };
      await fulfillJson(route, state.candidate);
      return;
    }
    if (path.endsWith('/teambition/status-defaults')) {
      await fulfillJson(route, statusDefaults());
      return;
    }
    if (path.endsWith('/teambition/admin/status-defaults/clear')) {
      check(body.stage === 'in_progress', 'clear targets only the selected stage');
      state.defaultStatusId = null;
      state.defaultChanges += 1;
      await fulfillJson(route, statusDefaults());
      return;
    }
    if (path.endsWith('/teambition/admin/status-defaults')) {
      check(body.stage === 'in_progress', 'set targets only the selected stage');
      check(['dev', 'joint'].includes(body.status_id), 'set uses a mapped candidate');
      state.defaultStatusId = body.status_id;
      state.defaultChanges += 1;
      await fulfillJson(route, statusDefaults());
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 404, message: `unsupported QA route: ${path}`, data: null }),
    });
  });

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
  await page.goto(`${base}/#/team/task-source`);
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();
  check(await page.getByText('Memhub 原生任务', { exact: true }).isVisible(), 'unconfigured team shows native source');

  await page.locator('input[name="teambition-project"]').fill('project-a');
  await page.locator('input[name="teambition-organization"]').fill('org-a');
  await page.getByRole('button', { name: '验证候选项目', exact: true }).click();
  await page.waitForURL((url) => url.origin === 'https://account.teambition.com');
  await page.goto(`${base}/api/v1/teambition/callback?code=qa-code&state=qa-state`);
  await page.getByText('业务设计工作台', { exact: true }).waitFor();
  check(!page.url().includes('teambition=candidate'), 'candidate callback parameters are consumed');
  check(await page.getByText('org-a', { exact: true }).isVisible(), 'validated organization is visible');
  check(await page.getByText('project-a', { exact: true }).isVisible(), 'validated project ID is visible');
  await page.screenshot({
    path: 'output/playwright/tb64/task-source-validated.png',
    fullPage: true,
    animations: 'disabled',
  });

  await page.getByRole('button', { name: '确认候选', exact: true }).click();
  await page.getByText('候选已确认，当前任务来源尚未变更。', { exact: true }).waitFor();
  check(state.configured === false && state.connected === false, 'confirmation does not change task source');
  await page.screenshot({
    path: 'output/playwright/tb64/task-source-confirmed.png',
    fullPage: true,
    animations: 'disabled',
  });

  await page.getByRole('button', { name: '取消候选', exact: true }).click();
  await page.getByText('候选已取消，原任务来源保持不变。', { exact: true }).waitFor();
  check(state.cancellations === 1 && state.configured === false, 'cancellation preserves native source');

  await page.evaluate(async () => {
    await fetch('/__qa/task-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        configured: true,
        connected: true,
        managementSource: 'deployment',
        defaultProjectId: 'project-a',
      }),
    });
  });
  await page.reload();
  await page.getByRole('heading', { name: '默认回写状态', exact: true }).waitFor();
  check(await page.getByText('dev、joint', { exact: true }).isVisible(), 'valid candidates are visible');
  await page.getByLabel('设置 开发中 默认回写状态', { exact: true }).selectOption('joint');
  await page.getByText('团队默认 · joint', { exact: true }).waitFor();
  check(state.defaultStatusId === 'joint', 'administrator sets this team default');
  await page.locator('._memory-task-source-defaults').screenshot({
    path: 'output/playwright/tb64/status-defaults-admin-desktop.png',
    animations: 'disabled',
  });
  await page.getByRole('button', { name: '清除 开发中 默认回写状态', exact: true }).click();
  await page.getByText('有多个候选，未设置时须明确选择', { exact: true }).waitFor();
  check(state.defaultStatusId === null && state.defaultChanges === 2, 'clear preserves the shared candidates');

  await page.goto(`${base}/#/?teambition=candidate&outcome=rejected&reason=authorization_changed`);
  await page.getByText('候选授权状态已变化，请重新发起验证。', { exact: true }).waitFor();
  check(!(await page.getByText('authorization_changed', { exact: true }).count()), 'callback reason is mapped to fixed copy');

  await page.evaluate(async () => {
    await fetch('/__qa/task-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ canManage: false }),
    });
  });
  await page.reload();
  await page.getByText('你可以查看团队任务来源，但只有团队所有者或管理员可以验证候选项目。', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '验证候选项目', exact: true }).count() === 0, 'member has no candidate start action');
  check(await page.getByRole('button', { name: '确认候选', exact: true }).count() === 0, 'member has no candidate confirmation action');
  check(await page.getByLabel('设置 开发中 默认回写状态', { exact: true }).count() === 0, 'member cannot change team defaults');
  check(await page.getByRole('button', { name: '清除 开发中 默认回写状态', exact: true }).count() === 0, 'member cannot clear team defaults');

  await page.setViewportSize({ width: 390, height: 844 });
  const collapse = page.locator('.tea-menu__fold');
  if (await collapse.count()) await collapse.click();
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('.tea-layout__sidebar');
    return sidebar && sidebar.getBoundingClientRect().width < 100;
  });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  check(!overflow, 'task source page fits a narrow viewport with collapsed navigation');
  await page.locator('._memory-task-source-defaults').screenshot({
    path: 'output/playwright/tb64/status-defaults-member-mobile.png',
    animations: 'disabled',
  });
  await page.screenshot({
    path: 'output/playwright/tb64/task-source-member-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });

  return {
    checks,
    fixture: 'real React UI with isolated Panel API and intercepted OAuth navigation',
    screenshots: [
      'output/playwright/tb64/task-source-validated.png',
      'output/playwright/tb64/task-source-confirmed.png',
      'output/playwright/tb64/status-defaults-admin-desktop.png',
      'output/playwright/tb64/status-defaults-member-mobile.png',
      'output/playwright/tb64/task-source-member-mobile.png',
    ],
  };
}

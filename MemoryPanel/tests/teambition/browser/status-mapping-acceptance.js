// Run with the dedicated tb64-pw07 Playwright CLI session and the Vite server on 5197.
async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5197';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const stages = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'];
  const longStatusId = `status-${'workflow-'.repeat(9)}review`;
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
  const state = {
    currentTeam: 'team-a',
    revision: 1,
    published: true,
    statusMap: {
      start: 'todo',
      dev: 'in_progress',
      joint: 'in_progress',
      done: 'done',
      cancelled: 'cancelled',
    },
    defaultStatusId: 'dev',
    statusNames: {
      start: '未完成',
      dev: '开发中',
      joint: '联调中',
      done: '已完成',
      cancelled: '已取消',
      [longStatusId]: '超长工作流复核状态',
    },
    replayLegacyProjectManagementError: false,
    workflowIds: new Set([
      'start', 'dev', 'joint', 'done', 'cancelled', longStatusId,
    ]),
    publications: [],
    mappingReads: 0,
    defaultReads: 0,
    statusNameReads: 0,
    failNextMappingRead: false,
  };

  const mappingView = (teamId) => ({
    configured: true,
    can_manage: teamId !== 'team-b',
    management_source: 'page',
    project_id: 'project-a',
    published: state.published,
    revision: state.revision,
    status_map: state.statusMap,
  });
  const teamView = () => ({
    team_id: state.currentTeam,
    name: 'Isolated Status Mapping QA',
    description: 'Browser-only shared mapping fixture.',
    owner_user_id: user.user_id,
    status: 'active',
    created_at: user.created_at,
    updated_at: user.updated_at,
    metadata_json: '{}',
  });
  const managementStatus = (teamId) => ({
    configured: true,
    connected: true,
    oauth_available: true,
    can_manage: teamId !== 'team-b',
    management_source: 'page',
    configuration_revision: 1,
    default_project_id: 'project-a',
    candidate: null,
  });
  const defaultsView = (teamId) => ({
    configured: true,
    can_manage: teamId !== 'team-b',
    project_id: 'project-a',
    stages: stages.map((stage) => {
      const candidates = Object.entries(state.statusMap)
        .filter(([, mappedStage]) => mappedStage === stage)
        .map(([statusId]) => statusId);
      const defaultStatusId = stage === 'in_progress' ? state.defaultStatusId : null;
      const effective = defaultStatusId !== null && candidates.includes(defaultStatusId);
      return {
        stage,
        candidates,
        default_status_id: defaultStatusId,
        default_effective: effective,
        resolution: effective
          ? 'team_default'
          : candidates.length === 1
            ? 'unique_candidate'
            : candidates.length > 1
              ? 'ambiguous'
              : 'unmapped',
      };
    }),
  });
  const fulfillJson = (route, data, status = 200) => route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify({
      code: status === 200 ? 0 : status,
      message: status === 200 ? 'ok' : data,
      request_id: 'tb64-pw07-http',
      data: status === 200 ? data : null,
    }),
  });

  await context.route('**/__qa/status-mapping', async (route) => {
    state.currentTeam = route.request().postDataJSON().teamId;
    await fulfillJson(route, teamView());
  });

  await context.route('**/api/v1/meta/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/meta/instances')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instances: [{ instance_id: 'instance-a', name: 'Isolated QA', gateway_endpoint: 'http://127.0.0.1' }],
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
      await fulfillJson(route, { items: [teamView()], total: 1 });
      return;
    }
    if (path.endsWith('/meta/team/get')) {
      await fulfillJson(route, teamView());
      return;
    }
    if (path.endsWith('/meta/team-member/list')) {
      await fulfillJson(route, {
        items: [{
          id: 'member-a', team_id: state.currentTeam, user_id: user.user_id, role: 'admin',
          joined_at: user.created_at, status: 'active', username: user.display_name,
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
    await fulfillJson(route, 'QA_UNSUPPORTED_META_ROUTE', 404);
  });

  await context.route('**/api/v1/teambition/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    if (path.endsWith('/teambition/admin/status')) {
      await fulfillJson(route, managementStatus(body.team_id));
      return;
    }
    if (path.endsWith('/teambition/status-names')) {
      state.statusNameReads += 1;
      await fulfillJson(route, {
        project_id: 'project-a',
        status_names: state.statusNames,
      });
      return;
    }
    if (path.endsWith('/teambition/status-mapping')) {
      state.mappingReads += 1;
      if (state.failNextMappingRead) {
        state.failNextMappingRead = false;
        await fulfillJson(route, 'TB_UPSTREAM_ERROR', 502);
        return;
      }
      await fulfillJson(route, mappingView(body.team_id));
      return;
    }
    if (path.endsWith('/teambition/status-defaults')) {
      state.defaultReads += 1;
      await fulfillJson(route, defaultsView(body.team_id));
      return;
    }
    if (path.endsWith('/teambition/admin/status-mapping/publish')) {
      state.publications.push(body);
      if (body.team_id !== 'team-a' && body.team_id !== 'team-c') {
        await fulfillJson(route, 'TB_MANAGEMENT_FORBIDDEN', 403);
        return;
      }
      if (body.expected_revision !== state.revision) {
        await fulfillJson(route, 'TB_STATUS_MAPPING_CHANGED', 409);
        return;
      }
      if (Object.keys(body.status_map).some((id) => !state.workflowIds.has(id))) {
        await fulfillJson(route, 'TB_STATUS_WORKFLOW_UNVERIFIED', 409);
        return;
      }
      if (state.replayLegacyProjectManagementError) {
        await fulfillJson(route, 'TB_PROJECT_MANAGEMENT_UNVERIFIED', 403);
        return;
      }
      const previousRevision = state.revision;
      state.statusMap = { ...body.status_map };
      state.revision += 1;
      state.published = true;
      await fulfillJson(route, {
        ...mappingView(body.team_id),
        previous_revision: previousRevision,
      });
      return;
    }
    await fulfillJson(route, 'TB_UPSTREAM_ERROR', 502);
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/api/v1/meta/instances`);
  await page.evaluate((sessionUser) => {
    localStorage.setItem('tdai-panel.session', JSON.stringify({
      instanceId: 'instance-a', instanceName: 'Isolated QA', userKey: 'key-a', user: sessionUser,
    }));
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-a');
    localStorage.setItem('tdai-panel.onboarded.usr-a', '1');
  }, user);
  await page.goto(`${base}/#/team/task-source`);
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();

  const mapping = page.locator('._memory-status-mapping');
  await page.getByRole('heading', { name: '共享状态映射', exact: true }).waitFor();
  check(await mapping.getByText('已发布', { exact: true }).isVisible(), 'published state is visible');
  check(await mapping.getByText('project-a', { exact: true }).isVisible(), 'project scope is visible');
  check(state.statusNameReads > 0, 'the page reads workflow names through status-names');
  check(
    await mapping.locator('[data-status-id="start"] ._memory-status-mapping-status-name').getByText('未完成', { exact: true }).isVisible() &&
      await mapping.locator('[data-status-id="done"] ._memory-status-mapping-status-name').getByText('已完成', { exact: true }).isVisible(),
    'official sample statuses display their real names',
  );
  check(
    await mapping.locator('[data-status-id="joint"] ._memory-status-mapping-status-name').getAttribute('title') === 'joint' &&
      await mapping.locator('[data-status-id="joint"] code').count() === 0,
    'the read-only mapping exposes the full status ID through title without a persistent code',
  );
  check(
    await mapping.locator('[data-status-id="dev"] ._memory-status-mapping-stage').getByText('开发中', { exact: true }).isVisible() &&
      await mapping.locator('[data-status-id="joint"] ._memory-status-mapping-stage').getByText('开发中', { exact: true }).isVisible(),
    'multiple statuses share one stage',
  );
  check(await mapping.getByText('未映射阶段：待规划、待验收', { exact: true }).isVisible(), 'missing stages and their impact are visible');
  check(await mapping.getByText(/原始查询、绑定和评论仍可用/).isVisible(), 'unrelated task operations remain available');
  check(await mapping.getByText(/已取消不按已完成解除前置阻塞/).isVisible(), 'cancelled dependencies do not count as done');
  check(
    await mapping.getByText('发布会影响关联此项目的所有团队。仅当前 Memhub 团队的有效所有者或管理员可发布。系统将使用你的 TB 授权核对工作流状态。', { exact: true }).isVisible(),
    'administrators see the Memhub-only publication permission and Teambition workflow authorization',
  );
  const order = await page.evaluate(() => {
    const mappingNode = document.querySelector('._memory-status-mapping');
    const defaultsNode = document.querySelector('._memory-task-source-defaults');
    return !!(mappingNode && defaultsNode &&
      (mappingNode.compareDocumentPosition(defaultsNode) & Node.DOCUMENT_POSITION_FOLLOWING));
  });
  check(order, 'shared mapping appears above team defaults');
  await page.getByText('唯一候选 · 未完成', { exact: true }).waitFor();
  const defaultSelect = page.getByTestId('default-status-in_progress');
  check(await defaultSelect.getAttribute('title') === 'dev', 'the selected default exposes its full status ID');
  check(
    await defaultSelect.locator('option[value="joint"]').getAttribute('title') === 'joint',
    'candidate options expose full status IDs through title',
  );
  await page.getByTestId('configure-status-mapping-backlog').click();
  await page.getByTestId('status-mapping-stage-guide').waitFor();
  check(
    await page.getByTestId('status-mapping-stage-guide').getByText(/待规划/).isVisible() &&
      state.publications.length === 0,
    'an unmapped stage locates its mapping guide without publishing',
  );
  await mapping.screenshot({
    path: 'output/playwright/tb64/status-mapping-admin-desktop.png',
    animations: 'disabled',
  });

  await page.getByRole('button', { name: '编辑映射', exact: true }).click();
  await page.getByLabel('状态 1 ID', { exact: true }).fill('dev');
  await page.getByRole('button', { name: '核对变化并发布', exact: true }).click();
  await page.getByText('状态 ID 不能为空、包含空白或重复。', { exact: true }).waitFor();
  check(state.publications.length === 0, 'client validation does not call publication');
  await page.getByLabel('状态 1 ID', { exact: true }).fill('start');
  await page.getByLabel('状态 dev 阶段', { exact: true }).selectOption('todo');
  await page.getByRole('button', { name: '添加状态', exact: true }).click();
  const addedRow = page.locator('._memory-status-mapping-edit-row').last();
  await addedRow.getByLabel(/ID$/).fill('unknown-status');
  await addedRow.getByLabel(/名称备注$/).fill('本地未知名称');
  check(await addedRow.getByLabel(/名称备注$/).inputValue() === '本地未知名称', 'unknown status names retain a local review note');
  await addedRow.getByLabel(/名称$/).selectOption(longStatusId);
  check(await addedRow.getByLabel(/ID$/).inputValue() === longStatusId, 'choosing a name retains the real status ID');
  check(await addedRow.getByLabel(/名称备注$/).count() === 0, 'known workflow names are not editable as local notes');
  await addedRow.getByLabel(/阶段$/).selectOption('in_review');
  await page.getByRole('button', { name: '核对变化并发布', exact: true }).click();
  await page.getByRole('dialog').waitFor();
  check(await page.getByRole('dialog').getByText(longStatusId, { exact: true }).isVisible(), 'review contains the added status ID');
  check(await page.getByRole('dialog').getByText(/基于版本 1/).isVisible(), 'review identifies the expected revision');
  check(await page.getByRole('dialog').getByText(/发布会影响关联此项目的所有团队/).isVisible(), 'review limits publication impact to the current project');
  await page.screenshot({
    path: 'output/playwright/tb64/status-mapping-publish-review.png',
    fullPage: true,
    animations: 'disabled',
  });
  const readsBeforePublish = { mapping: state.mappingReads, defaults: state.defaultReads };
  state.defaultStatusId = 'joint';
  state.failNextMappingRead = true;
  await page.getByRole('button', { name: '确认发布共享映射', exact: true }).click();
  await page.getByText(/服务端已接受发布请求 .*但重新读取失败/).waitFor();
  check(state.revision === 2, 'mock server advances the shared revision once');
  check(state.publications.at(-1).expected_revision === 1, 'publication uses the reviewed revision');
  check(state.publications.at(-1).status_map.dev === 'todo', 'publication uses the edited stage');
  check(state.publications.at(-1).status_map[longStatusId] === 'in_review', 'publication includes the added status ID');
  check(state.mappingReads > readsBeforePublish.mapping, 'successful publication rereads the mapping');
  check(state.defaultReads === readsBeforePublish.defaults, 'a failed mapping reread does not read defaults');
  await page.getByText('团队默认 · 开发中', { exact: true }).waitFor();
  const publicationsBeforeReconcile = state.publications.length;
  const readsBeforeReconcile = { mapping: state.mappingReads, defaults: state.defaultReads };
  await page.getByRole('button', { name: '重新读取发布结果', exact: true }).click();
  await page.getByText('已重新读取共享映射和团队默认值，可以核对当前生效结果。', { exact: true }).waitFor();
  await page.getByText('团队默认 · 联调中', { exact: true }).waitFor();
  check(state.mappingReads > readsBeforeReconcile.mapping, 'reconciliation rereads the shared mapping');
  check(state.defaultReads > readsBeforeReconcile.defaults, 'reconciliation refreshes the team-default component');
  check(state.publications.length === publicationsBeforeReconcile, 'reconciliation does not resend publication');
  check(await page.getByText('团队默认 · 开发中', { exact: true }).count() === 0, 'stale team defaults are replaced after reconciliation');

  await page.getByRole('button', { name: '编辑映射', exact: true }).click();
  await page.getByLabel('状态 joint 阶段', { exact: true }).selectOption('in_review');
  await page.getByRole('button', { name: '核对变化并发布', exact: true }).click();
  state.replayLegacyProjectManagementError = true;
  await page.getByRole('button', { name: '确认发布共享映射', exact: true }).click();
  await page.getByText(/上次发布未通过旧版权限校验/).waitFor();
  check(state.revision === 2 && state.statusMap.joint === 'in_progress', 'a replayed legacy error preserves the active mapping');
  check(await page.getByText(/原共享映射保持不变/).isVisible(), 'legacy errors confirm that the active mapping is unchanged');
  check(await page.getByText(/返回编辑，重新核对映射后再发布/).isVisible(), 'legacy replay directs the user to a fresh review instead of repeating the request');
  await page.getByRole('button', { name: '返回编辑', exact: true }).click();
  await page.getByRole('button', { name: '取消编辑', exact: true }).click();
  state.replayLegacyProjectManagementError = false;

  await page.getByRole('button', { name: '编辑映射', exact: true }).click();
  await page.getByLabel('状态 joint 阶段', { exact: true }).selectOption('in_review');
  await page.getByRole('button', { name: '核对变化并发布', exact: true }).click();
  state.revision = 3;
  await page.getByRole('button', { name: '确认发布共享映射', exact: true }).click();
  await page.getByText(/共享映射版本已变化/).waitFor();
  check(state.statusMap.joint === 'in_progress', 'a version conflict does not overwrite the active rule');
  await page.getByRole('button', { name: '读取最新映射并保留草稿', exact: true }).click();
  await page.getByText(/已读取版本 3，草稿仍保留/).waitFor();
  check(await page.getByLabel('状态 joint 阶段', { exact: true }).inputValue() === 'in_review', 'the local draft survives a conflict refresh');
  await page.getByRole('button', { name: '核对变化并发布', exact: true }).click();
  check(await page.getByRole('dialog').getByText(/基于版本 3/).isVisible(), 'the renewed review targets the latest revision');
  await page.getByRole('button', { name: '确认发布共享映射', exact: true }).click();
  await page.getByText(/共享状态映射已发布并重新读取/).waitFor();
  check(state.revision === 4 && state.statusMap.joint === 'in_review', 'a fresh confirmation publishes the retained draft');

  state.defaultStatusId = 'dev';
  await page.evaluate(async () => {
    await fetch('/__qa/status-mapping', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ teamId: 'team-b' }),
    });
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-b');
  });
  await page.reload();
  await page.getByText(/你可以查看共享状态映射，但不能修改/).waitFor();
  check(await mapping.getByText(/仅当前 Memhub 团队的有效所有者或管理员可发布/).isVisible(), 'members see the Memhub-only publication restriction');
  check(await page.getByRole('button', { name: '编辑映射', exact: true }).count() === 0, 'members have no edit action');
  check(
    await mapping.getByText('开发中默认状态 开发中 已失效，请联系团队所有者或管理员重新设置。', { exact: true }).isVisible(),
    'members are directed to a team owner or administrator for inactive defaults',
  );
  check(
    await page.locator('._memory-task-source-default-candidates span[title="dev"]').getByText('开发中', { exact: true }).isVisible() &&
      await page.locator('._memory-task-source-default-candidates span[title="joint"]').getByText('联调中', { exact: true }).isVisible(),
    'read-only members can see candidate names and inspect their full IDs',
  );
  check(
    await mapping.locator('[data-status-id="joint"]').getByText('待验收', { exact: true }).isVisible(),
    'the second team reads the same stage for the shared status',
  );
  check(await mapping.getByText('4', { exact: true }).isVisible(), 'the second team reads the same revision');

  await page.setViewportSize({ width: 390, height: 844 });
  const collapse = page.locator('.tea-menu__fold');
  if (await collapse.count()) await collapse.click();
  const mobileLayout = await page.evaluate(() => {
    const shell = document.querySelector('._memory-task-source').getBoundingClientRect();
    return {
      left: shell.left,
      right: shell.right,
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  check(mobileLayout.left >= 0 && mobileLayout.right <= mobileLayout.viewport, '390px task source stays inside the viewport');
  check(mobileLayout.scrollWidth <= mobileLayout.viewport, 'long status IDs do not cause horizontal overflow');
  await page.screenshot({
    path: 'output/playwright/tb64/status-mapping-member-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });
  await mapping.locator('.tea-alert').first().evaluate((element) => {
    element.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -12);
  });
  const mappingContentFits = await page.evaluate(() => {
    const alert = document.querySelector('._memory-status-mapping .tea-alert').getBoundingClientRect();
    const missing = document.querySelector('._memory-status-mapping-missing').getBoundingClientRect();
    const lastRow = document.querySelector('._memory-status-mapping-row:last-child').getBoundingClientRect();
    return alert.top >= 0 && missing.top >= alert.bottom && lastRow.bottom <= window.innerHeight;
  });
  check(mappingContentFits, '390px scrolled view shows permissions, unmapped impact and the full table');
  await page.screenshot({
    path: 'output/playwright/tb64/status-mapping-member-mobile-scrolled.png',
    animations: 'disabled',
  });

  state.published = false;
  state.revision = 0;
  state.statusMap = {};
  await page.evaluate(async () => {
    await fetch('/__qa/status-mapping', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ teamId: 'team-c' }),
    });
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-c');
  });
  await page.reload();
  await mapping.getByText('未发布', { exact: true }).waitFor();
  check(await mapping.getByText(/依赖这些阶段的领取或回写将被阻止/).isVisible(), 'unpublished mapping explains limited operation blocking');
  check(await mapping.getByText(/原始查询、绑定和评论仍可用/).isVisible(), 'unpublished mapping preserves query, bind and comment access');

  return {
    checks,
    fixture: 'real #/team/task-source route with an isolated mock Panel HTTP service',
    screenshots: [
      'output/playwright/tb64/status-mapping-admin-desktop.png',
      'output/playwright/tb64/status-mapping-publish-review.png',
      'output/playwright/tb64/status-mapping-member-mobile.png',
      'output/playwright/tb64/status-mapping-member-mobile-scrolled.png',
    ],
  };
}

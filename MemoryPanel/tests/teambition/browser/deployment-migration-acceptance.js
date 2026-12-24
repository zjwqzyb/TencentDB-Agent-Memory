// Run against the isolated nightweb12 Vite server on port 5212.
async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5212';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const stages = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'];
  const user = {
    user_id: 'usr-migration-a', auth_provider: 'local', external_id: 'usr-migration-a',
    username: 'migration-admin', display_name: 'Isolated Migration Admin', status: 'active',
    created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z', user_type: 'user',
  };
  const project = (id) => ({
    id, organization_id: 'org-migration-a', name: `Isolated ${id}`, unique_id_prefix: 'QA',
  });
  const deploymentMap = { dev: 'in_progress', review: 'done', done: 'done' };
  const longProjectId = `tb-project-${'x'.repeat(180)}`;
  const state = {};
  let commitAttempts = 0;
  const resetMulti = () => Object.assign(state, {
    currentTeam: 'team-migration-a', canManage: true, managementSource: 'deployment',
    projectIds: ['tb-project-a', 'tb-project-b', 'tb-project-c'], defaultProjectId: 'tb-project-b',
    organizationId: 'org-migration-a', configurationRevision: 0, mappingState: 'published', sharedRevision: 4,
    sharedMap: { dev: 'in_progress', review: 'in_review', done: 'done' },
    activeClaims: [{ task_id: 'task-tb-claim-a', agent_id: 'agt-claim-a' }],
    pendingWrites: [{
      confirmation_id: 'confirmation-c', request_id: 'pending-c', operation: 'update',
      task_id: 'task-tb-pending-c', agent_id: 'agt-pending-c', user_id: user.user_id,
      state: 'indeterminate', updated_at: '2026-12-23T13:30:00.000Z',
      reconciliation: { state: 'unknown', reason: 'still_indeterminate' },
    }],
    failNextCommit: false, commits: [], previews: [], publishAttempts: [],
  });
  resetMulti();

  const teamView = () => ({
    team_id: state.currentTeam, name: 'Isolated Deployment Migration QA', description: 'Browser-only fixture.',
    owner_user_id: user.user_id, status: 'active', created_at: user.created_at,
    updated_at: user.updated_at, metadata_json: '{}',
  });
  const managementStatus = () => ({
    configured: true, connected: true, oauth_available: true, can_manage: state.canManage,
    management_source: state.managementSource, configuration_revision: state.configurationRevision,
    default_project_id: state.defaultProjectId, project_ids: state.projectIds,
    project: project(state.defaultProjectId), candidate: null,
  });
  const mappingView = () => ({
    configured: true, can_manage: state.canManage, management_source: state.managementSource,
    project_id: state.defaultProjectId, published: state.managementSource === 'page' && state.mappingState === 'published',
    revision: state.managementSource === 'page' && state.mappingState === 'published' ? state.sharedRevision : 0,
    status_map: state.managementSource === 'deployment'
      ? deploymentMap
      : state.mappingState === 'published' ? state.sharedMap : {},
    ...(state.managementSource === 'page' ? {
      draft: state.mappingState === 'draft',
      draft_status_map: state.mappingState === 'draft' ? deploymentMap : null,
      deployment_status_map: deploymentMap,
      differences: state.mappingState === 'published'
        ? [{ status_id: 'review', deployment_stage: 'done', shared_stage: 'in_review' }]
        : [],
      invalid_defaults: [],
    } : {}),
  });
  const defaultsView = () => {
    const effectiveMap = state.managementSource === 'page' && state.mappingState === 'published'
      ? state.sharedMap : {};
    return {
      configured: true, can_manage: state.canManage, project_id: state.defaultProjectId,
      stages: stages.map((stage) => {
        const candidates = Object.entries(effectiveMap).filter(([, value]) => value === stage).map(([id]) => id);
        const defaultStatusId = stage === 'done' ? 'review' : null;
        const effective = defaultStatusId !== null && candidates.includes(defaultStatusId);
        return {
          stage, candidates, default_status_id: defaultStatusId, default_effective: effective,
          resolution: effective ? 'team_default' : candidates.length === 1 ? 'unique_candidate' : candidates.length > 1 ? 'ambiguous' : 'unmapped',
        };
      }),
    };
  };
  const fulfillJson = (route, data, status = 200) => route.fulfill({
    status, contentType: 'application/json', body: JSON.stringify({
      code: status === 200 ? 0 : status, message: status === 200 ? 'ok' : data,
      request_id: 'tb64-nightweb12-http', data: status === 200 ? data : null,
    }),
  });

  await context.route('**/__qa/deployment-migration', async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === 'multi') resetMulti();
    if (body.action === 'clear-claims') state.activeClaims = [];
    if (body.action === 'fail-next-commit') state.failNextCommit = true;
    if (body.action === 'other-team-publish') {
      state.mappingState = 'published';
      state.sharedRevision = 1;
      state.sharedMap = { ...deploymentMap, review: 'in_review' };
    }
    if (body.action === 'draft') {
      resetMulti();
      Object.assign(state, {
        currentTeam: 'team-migration-draft', projectIds: ['tb-project-draft'], defaultProjectId: 'tb-project-draft',
        mappingState: 'unpublished', sharedRevision: 0, sharedMap: {}, activeClaims: [], pendingWrites: [],
      });
    }
    if (body.action === 'long-id') {
      resetMulti();
      Object.assign(state, {
        currentTeam: 'team-migration-long-id', projectIds: [longProjectId], defaultProjectId: longProjectId,
        activeClaims: [], pendingWrites: [],
      });
    }
    if (body.action === 'member') {
      resetMulti();
      state.currentTeam = 'team-migration-member';
      state.canManage = false;
      state.activeClaims = [];
    }
    await fulfillJson(route, { currentTeam: state.currentTeam });
  });

  await context.route('**/api/v1/meta/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/meta/instances')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        instances: [{ instance_id: 'instance-migration-a', name: 'Isolated Migration QA', gateway_endpoint: 'http://127.0.0.1' }],
        capabilities: { analyticsEnabled: false },
      }) });
      return;
    }
    if (path.endsWith('/meta/auth/verify')) { await fulfillJson(route, { valid: true, user }); return; }
    if (path.endsWith('/meta/team/list')) { await fulfillJson(route, { items: [teamView()], total: 1 }); return; }
    if (path.endsWith('/meta/team/get')) { await fulfillJson(route, teamView()); return; }
    if (path.endsWith('/meta/team-member/list')) {
      await fulfillJson(route, { items: [{
        id: 'member-migration-a', team_id: state.currentTeam, user_id: user.user_id,
        role: state.canManage ? 'admin' : 'member', joined_at: user.created_at, status: 'active', username: user.display_name,
      }], total: 1 });
      return;
    }
    if (path.endsWith('/meta/agent/list')) { await fulfillJson(route, { items: [], total: 0 }); return; }
    if (path.endsWith('/meta/user/get')) { await fulfillJson(route, user); return; }
    if (path.endsWith('/meta/config/user/get')) { await fulfillJson(route, { items: [] }); return; }
    await fulfillJson(route, 'QA_UNSUPPORTED_META_ROUTE', 404);
  });

  await context.route('**/api/v1/teambition/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    if (path.endsWith('/teambition/admin/status')) { await fulfillJson(route, managementStatus()); return; }
    if (path.endsWith('/teambition/status-mapping')) { await fulfillJson(route, mappingView()); return; }
    if (path.endsWith('/teambition/status-defaults')) { await fulfillJson(route, defaultsView()); return; }
    if (path.endsWith('/teambition/admin/management-migration/preview')) {
      state.previews.push(body);
      const target = body.target_project_id;
      const removed = state.projectIds.filter((id) => id !== target);
      await fulfillJson(route, {
        management_source: 'deployment', organization_id: state.organizationId,
        project_ids: state.projectIds, default_project_id: state.defaultProjectId,
        project: project(target), target_project_id: target, removed_project_ids: removed,
        project_checks: removed.map((projectId, index) => ({
          project_id: projectId,
          active_claims: index === 0 ? state.activeClaims : [],
          pending_writes: index === removed.length - 1 ? state.pendingWrites : [],
          old_session_count: index === removed.length - 1 ? 2 : 1,
        })),
        status_mapping: {
          state: state.mappingState, revision: state.sharedRevision,
          status_map: state.mappingState === 'published' ? state.sharedMap : {},
          deployment_status_map: deploymentMap,
          differences: state.mappingState === 'published'
            ? [{ status_id: 'review', deployment_stage: 'done', shared_stage: 'in_review' }]
            : [],
          invalid_defaults: [{ stage: 'done', status_id: 'review', reason: 'status_not_in_shared_mapping' }],
        },
      });
      return;
    }
    if (path.endsWith('/teambition/admin/management-migration')) {
      commitAttempts += 1;
      state.commits.push(body);
      if (state.failNextCommit) {
        state.failNextCommit = false;
        await fulfillJson(route, 'TB_CONFIGURATION_WRITE_FAILED', 500);
        return;
      }
      if (state.activeClaims.length > 0) { await fulfillJson(route, 'TB_MIGRATION_CLAIMS_ACTIVE', 409); return; }
      const previousRevision = state.configurationRevision;
      state.managementSource = 'page';
      state.configurationRevision += 1;
      state.defaultProjectId = body.target_project_id;
      state.projectIds = [body.target_project_id];
      if (state.mappingState !== 'published') state.mappingState = 'draft';
      await fulfillJson(route, {
        management_source: 'page', configuration_revision: state.configurationRevision, previous_revision: previousRevision,
        organization_id: state.organizationId, project_id: body.target_project_id,
        project_name: project(body.target_project_id).name, default_project_id: body.target_project_id,
        allowed_project_ids: [body.target_project_id], removed_project_ids: body.confirmed_removed_project_ids,
        migration_marker: { source: 'deployment', from_project_ids: body.expected_project_ids, request_id: body.request_id },
        status_mapping: { state: state.mappingState, revision: state.sharedRevision, status_map: state.mappingState === 'published' ? state.sharedMap : {} },
        audit: { request_id: body.request_id, action: 'migrate_management', result: 'applied' },
      });
      return;
    }
    if (path.endsWith('/teambition/admin/status-mapping/publish')) {
      state.publishAttempts.push(body);
      if (body.expected_revision !== state.sharedRevision || state.mappingState === 'published') {
        await fulfillJson(route, 'TB_STATUS_MAPPING_CHANGED', 409);
        return;
      }
      const previousRevision = state.sharedRevision;
      state.sharedMap = { ...body.status_map };
      state.sharedRevision += 1;
      state.mappingState = 'published';
      await fulfillJson(route, { ...mappingView(), previous_revision: previousRevision });
      return;
    }
    await fulfillJson(route, 'TB_UPSTREAM_ERROR', 502);
  });

  const qa = async (action) => {
    await page.evaluate(async (actionName) => {
      await fetch('/__qa/deployment-migration', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: actionName }),
      });
    }, action);
  };
  const selectMultiTarget = async () => {
    await page.getByRole('button', { name: '迁移到页面管理', exact: true }).click();
    const radios = page.locator('input[name="migration-target-project"]');
    check(await radios.count() === 3, 'multi-project migration lists the original scope');
    check(await radios.nth(0).isChecked() === false && await radios.nth(1).isChecked() === false && await radios.nth(2).isChecked() === false, 'multi-project migration has no preselection');
    check(await page.getByText('原默认项目', { exact: true }).count() === 1, 'the original default is labelled once in selection');
    check(await page.getByRole('button', { name: '核对迁移影响', exact: true }).isDisabled(), 'review requires an explicit target');
    await page.locator('input[name="migration-target-project"][value="tb-project-a"]').check();
    await page.getByRole('button', { name: '核对迁移影响', exact: true }).click();
    await page.getByRole('heading', { name: '将移除的项目', exact: true }).waitFor();
  };
  const completeMultiReview = async () => {
    for (const projectId of ['tb-project-b', 'tb-project-c']) {
      await page.locator(`[data-project-id="${projectId}"] input[type="checkbox"]`).check();
    }
    await page.locator('.tb-management-migration-section input[type="checkbox"]').last().check();
    await page.getByLabel('未决写入确认原因', { exact: true }).fill('已按 pending-c 回读，结果仍未知；保留原请求并同意仅交接管理权。');
  };
  const readProjectLayout = async () => page.locator('.tb-management-migration-target-project').evaluate((element) => {
    const name = element.querySelector('strong').getBoundingClientRect();
    const idElement = element.querySelector('code');
    const id = idElement.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(idElement);
    return {
      separateLines: id.top >= name.bottom,
      idClientWidth: idElement.clientWidth,
      idScrollWidth: idElement.scrollWidth,
      idFragmentCount: range.getClientRects().length,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/api/v1/meta/instances`);
  await page.evaluate((sessionUser) => {
    localStorage.setItem('tdai-panel.session', JSON.stringify({
      instanceId: 'instance-migration-a', instanceName: 'Isolated Migration QA', userKey: 'key-migration-a', user: sessionUser,
    }));
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-migration-a');
    localStorage.setItem('tdai-panel.onboarded.usr-migration-a', '1');
  }, user);
  await page.goto(`${base}/#/team/task-source`);
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();
  check(await page.getByText('由部署配置管理', { exact: true }).isVisible(), 'deployment management is explicit');

  await selectMultiTarget();
  check(await page.locator('[data-project-id="tb-project-b"]').getByText(/存在阻止迁移的有效领取/).isVisible(), 'removed-project claims are listed as blockers');
  check(await page.getByRole('button', { name: '确认迁移到页面管理', exact: true }).isDisabled(), 'active claims prevent confirmation');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-claims-blocked.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  check(state.commits.length === 0, 'cancelling never commits migration');
  await qa('clear-claims');

  await selectMultiTarget();
  check(await page.getByText('已完成 → 待验收', { exact: true }).count() === 0, 'mapping uses separate stage columns instead of a flattened label');
  check(await page.locator('[data-status-id="review"]').getByText('待验收', { exact: true }).isVisible(), 'shared mapping difference uses the existing Chinese stage name');
  check(await page.getByRole('dialog').getByText(/已完成默认状态 review 已失效：该状态不在现有共享映射中/).isVisible(), 'invalid defaults use an accurate Chinese explanation');
  check(await page.getByRole('dialog').getByText(/status_not_in_shared_mapping/).count() === 0, 'internal invalid-default reason codes are hidden');
  check(await page.locator('[data-project-id="tb-project-c"]').getByText('pending-c', { exact: true }).isVisible(), 'pending request ID is visible');
  check(await page.locator('[data-project-id="tb-project-c"]').getByText('confirmation-c', { exact: true }).isVisible(), 'pending confirmation ID is visible');
  check(await page.locator('[data-project-id="tb-project-c"]').getByText('修改任务', { exact: true }).isVisible(), 'pending operation is visible');
  check(await page.locator('[data-project-id="tb-project-c"]').getByText('task-tb-pending-c', { exact: true }).isVisible(), 'pending task ID is visible');
  check(await page.locator('[data-project-id="tb-project-c"]').getByText(/核对结果.*原请求结果仍无法确定/).isVisible(), 'pending reconciliation outcome is visible');
  await completeMultiReview();
  await qa('fail-next-commit');
  await page.getByRole('button', { name: '确认迁移到页面管理', exact: true }).click();
  await page.getByText(/保存失败，原部署配置和任务来源保持不变/).waitFor();
  check(state.managementSource === 'deployment', 'a save failure keeps deployment management');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByText('由部署配置管理', { exact: true }).waitFor();

  await selectMultiTarget();
  await completeMultiReview();
  await page.locator('.tb-management-migration-modal .tea-dialog__body').evaluate((element) => element.scrollTo({ top: 0 }));
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-review-desktop.png', fullPage: true, animations: 'disabled' });
  const desktopProjectLayout = await readProjectLayout();
  check(desktopProjectLayout.separateLines, 'desktop project name and project ID use separate lines');
  check(desktopProjectLayout.idFragmentCount === 1, 'desktop regular project ID remains unbroken');
  check(desktopProjectLayout.idScrollWidth <= desktopProjectLayout.idClientWidth, 'desktop project ID does not overflow');
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => {
    const dialog = document.querySelector('.tb-management-migration-modal').getBoundingClientRect();
    const confirm = document.querySelector('.tb-management-migration-confirm').getBoundingClientRect();
    return {
      dialogLeft: dialog.left, dialogRight: dialog.right, viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      confirmTop: confirm.top, confirmBottom: confirm.bottom, height: window.innerHeight,
    };
  });
  check(mobile.dialogLeft >= 0 && mobile.dialogRight <= mobile.viewport, '390px migration dialog stays inside the viewport');
  check(mobile.scrollWidth <= mobile.viewport, '390px migration dialog has no horizontal overflow');
  check(mobile.confirmTop >= 0 && mobile.confirmBottom <= mobile.height, '390px confirmation remains visible in the fixed footer');
  const projectLayout = await readProjectLayout();
  check(projectLayout.separateLines, '390px project name and project ID use separate lines');
  check(projectLayout.idFragmentCount === 1, '390px regular project ID remains unbroken');
  check(projectLayout.idScrollWidth <= projectLayout.idClientWidth, '390px project ID does not overflow');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-review-mobile.png', fullPage: true, animations: 'disabled' });
  await page.locator('.tb-management-migration-mapping').evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-mapping-mobile.png', fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '确认迁移到页面管理', exact: true }).click();
  await page.getByText(/已迁移到页面管理，仅保留 tb-project-a/).waitFor();
  const successCommit = state.commits.at(-1);
  check(successCommit.target_project_id === 'tb-project-a', 'commit keeps the explicitly selected non-default project');
  check(JSON.stringify(successCommit.confirmed_removed_project_ids) === JSON.stringify(['tb-project-b', 'tb-project-c']), 'commit confirms every removed project');
  check(JSON.stringify(successCommit.pending_write_confirmation_ids) === JSON.stringify(['confirmation-c']), 'commit includes the pending confirmation ID');
  check(successCommit.pending_write_reason.includes('pending-c'), 'commit includes the reconciliation reason');
  check(successCommit.request_id.length > 0, 'commit includes a request ID');
  check(successCommit.expected_organization_id === 'org-migration-a', 'commit keeps the reviewed organization');
  check(JSON.stringify(successCommit.expected_project_ids) === JSON.stringify(['tb-project-a', 'tb-project-b', 'tb-project-c']), 'commit keeps the reviewed project scope');
  check(successCommit.expected_status_mapping_revision === 4, 'commit keeps the reviewed shared mapping revision');
  check(state.managementSource === 'page' && state.defaultProjectId === 'tb-project-a', 'page configuration is effective after success');

  await page.reload();
  await page.getByRole('heading', { name: '共享状态映射', exact: true }).waitFor();
  check(await page.locator('._memory-status-mapping [data-status-id="review"]').getByText('待验收', { exact: true }).isVisible(), 'reopened settings reread the adopted shared mapping');

  await qa('draft');
  await page.reload();
  await page.getByRole('button', { name: '迁移到页面管理', exact: true }).click();
  check(await page.locator('input[name="migration-target-project"]').isChecked(), 'a single project is explicitly retained');
  check(await page.getByText('单项目沿用', { exact: true }).isVisible(), 'single-project retention is visible');
  await page.getByRole('button', { name: '核对迁移影响', exact: true }).click();
  await page.getByText(/原映射仅作草稿/).first().waitFor();
  check(await page.getByText(/草稿不参与阶段、领取、依赖或回写判断/).isVisible(), 'draft consequences are visible before migration');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-draft-review.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '确认迁移到页面管理', exact: true }).click();
  await page.getByText(/原部署映射已保留为草稿/).waitFor();

  await page.reload();
  const mapping = page.locator('._memory-status-mapping');
  await mapping.getByRole('button', { name: '编辑映射', exact: true }).waitFor();
  for (const statusId of Object.keys(deploymentMap)) {
    check(await mapping.locator(`[data-status-id="${statusId}"]`).count() === 1, `reopened settings show persisted draft ${statusId}`);
  }
  await mapping.getByRole('button', { name: '编辑映射', exact: true }).click();
  await mapping.getByRole('button', { name: '核对草稿并发布', exact: true }).click();
  await page.getByRole('dialog').getByText(/基于版本 0/).waitFor();
  check(await page.getByRole('dialog').locator('.tb-status-mapping-review-list li').count() === 3, 'draft publication reviews all three mapping rows');
  check(await page.getByRole('button', { name: '返回编辑', exact: true }).isVisible(), 'draft publication can return to editing');
  check(await page.getByRole('button', { name: '确认发布共享映射', exact: true }).isVisible(), 'draft publication confirmation is visible');
  check(await page.getByRole('dialog').getByText(/仅当前 Memhub 团队的有效所有者或管理员可发布/).isVisible(), 'draft publication explains the Memhub-only management permission');
  check(await page.getByRole('dialog').getByText(/使用你的 TB 授权核对工作流状态/).isVisible(), 'draft publication retains Teambition workflow authorization');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-draft-publish.png', fullPage: true, animations: 'disabled' });
  await qa('other-team-publish');
  await page.getByRole('button', { name: '确认发布共享映射', exact: true }).click();
  await page.getByText(/共享映射版本已变化/).waitFor();
  check(state.sharedMap.review === 'in_review' && state.sharedRevision === 1, 'another team publication is not overwritten');
  await page.getByRole('button', { name: '读取最新映射并重看差异', exact: true }).click();
  await mapping.getByRole('button', { name: '核对差异并采用共享映射', exact: true }).click();
  await page.getByRole('dialog').getByText(/本次只核对旧迁移草稿与现有规则的差异/).waitFor();
  await page.getByRole('dialog').getByText(/基于版本 1/).waitFor();
  check(await page.getByRole('dialog').getByText('review', { exact: true }).isVisible(), 'adoption review identifies the changed status');
  check(await page.getByRole('dialog').getByText('已完成 → 待验收', { exact: true }).isVisible(), 'adoption review shows the old draft and published stages');
  check(await page.getByRole('button', { name: '确认发布共享映射', exact: true }).count() === 0, 'adoption cannot publish over the existing shared mapping');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-draft-shared-conflict.png', fullPage: true, animations: 'disabled' });
  const attemptsBeforeAdopt = state.publishAttempts.length;
  await page.getByRole('button', { name: '确认采用现有共享映射', exact: true }).click();
  await mapping.getByText(/旧迁移草稿未覆盖共享规则/).waitFor();
  check(state.publishAttempts.length === attemptsBeforeAdopt, 'adopting the shared mapping does not resubmit the old draft');
  check(state.sharedMap.review === 'in_review', 'the other team mapping remains active after adoption');

  await qa('long-id');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: '迁移到页面管理', exact: true }).click();
  await page.getByRole('button', { name: '核对迁移影响', exact: true }).click();
  await page.locator('.tb-management-migration-target-project').waitFor();
  const longIdLayout = await readProjectLayout();
  check(longIdLayout.separateLines, '390px extremely long project ID stays below the project name');
  check(longIdLayout.idScrollWidth <= longIdLayout.idClientWidth, '390px extremely long project ID wraps inside its container');
  check(longIdLayout.documentWidth <= longIdLayout.viewportWidth, '390px extremely long project ID causes no page overflow');
  await page.screenshot({ path: 'output/playwright/tb64/deployment-migration-long-id-mobile.png', fullPage: true, animations: 'disabled' });

  await qa('member');
  await page.reload();
  await page.getByText('由部署配置管理', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '迁移到页面管理', exact: true }).count() === 0, 'ordinary members have no migration action');
  check(await page.getByText(/只有团队所有者或管理员/).isVisible(), 'ordinary members retain read-only source visibility');

  return {
    checks,
    fixture: 'real #/team/task-source route with isolated mock Panel HTTP; no real team or task writes',
    commits: commitAttempts,
    screenshots: [
      'output/playwright/tb64/deployment-migration-claims-blocked.png',
      'output/playwright/tb64/deployment-migration-review-desktop.png',
      'output/playwright/tb64/deployment-migration-review-mobile.png',
      'output/playwright/tb64/deployment-migration-mapping-mobile.png',
      'output/playwright/tb64/deployment-migration-draft-review.png',
      'output/playwright/tb64/deployment-migration-draft-publish.png',
      'output/playwright/tb64/deployment-migration-draft-shared-conflict.png',
      'output/playwright/tb64/deployment-migration-long-id-mobile.png',
    ],
  };
}

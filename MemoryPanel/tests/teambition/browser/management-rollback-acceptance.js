// Run against the isolated Vite server on port 5213.
async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5213';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const user = {
    user_id: 'usr-rollback-a', auth_provider: 'local', external_id: 'usr-rollback-a',
    username: 'rollback-admin', display_name: 'Isolated Rollback Admin', status: 'active',
    created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z', user_type: 'user',
  };
  const longNativeTaskId = `task-native-${'n'.repeat(150)}`;
  const state = {};
  let commitAttempts = 0;
  let previewAttempts = 0;
  const reset = (mode = 'active') => Object.assign(state, {
    mode, canManage: true, migrated: true, managementSource: 'page', configured: mode === 'active',
    revision: 7, generation: 4, pageProjectId: 'page-project-long-' + 'p'.repeat(80),
    deploymentProjectIds: ['deploy-a', 'deploy-b'], defaultProjectId: 'deploy-a',
    organizationId: 'org-rollback-a', statusMap: { start: 'todo', done: 'done' },
    sourceClaims: [{
      task_id: 'task-tb-source-claim', external_id: 'external-source-claim', agent_id: 'agt-source',
      user_id: user.user_id, state: 'claimed', claimed_at: '2026-12-23T13:00:00.000Z',
      updated_at: '2026-12-23T13:01:00.000Z',
    }],
    nativeClaims: [], pendingWrites: [{
      confirmation_id: 'confirmation-deploy-b-digest', request_id: 'pending-request-b', operation: 'update',
      task_id: 'task-tb-pending-b', agent_id: 'agt-pending', user_id: user.user_id,
      state: 'indeterminate', updated_at: '2026-12-23T13:02:00.000Z',
      reconciliation: { state: 'unknown', reason: 'still_indeterminate' },
    }, {
      confirmation_id: 'confirmation-deploy-b-digest', request_id: 'pending-request-b-2', operation: 'comment',
      task_id: 'task-tb-pending-b-2', agent_id: 'agt-pending', user_id: user.user_id,
      state: 'pending', updated_at: '2026-12-23T13:03:00.000Z',
      reconciliation: { state: 'unknown', reason: 'still_pending' },
    }],
    commits: [], previews: 0, failNextCommit: false, conflictNextCommit: false,
    defaultStatusChanges: [{
      stage: 'done', previous_status_id: null, next_status_id: 'done', reason: 'target_changed',
    }],
  });
  reset();

  const project = (id) => ({ id, organization_id: state.organizationId, name: `Isolated ${id}`, unique_id_prefix: 'QA' });
  const teamView = () => ({
    team_id: 'team-rollback-a', name: 'Isolated Rollback QA', description: 'Browser-only fixture.',
    owner_user_id: user.user_id, status: 'active', created_at: user.created_at,
    updated_at: user.updated_at, metadata_json: '{}',
  });
  const managementStatus = () => ({
    configured: state.configured, connected: false, oauth_available: true, can_manage: state.canManage,
    management_source: state.managementSource, configuration_revision: state.revision,
    association_generation: state.generation,
    default_project_id: state.managementSource === 'deployment' ? state.defaultProjectId : state.configured ? state.pageProjectId : null,
    ...(state.managementSource === 'deployment' ? { project_ids: state.deploymentProjectIds } : {}),
    ...(state.configured && state.managementSource === 'page' ? { project: project(state.pageProjectId) } : {}),
    candidate: null,
  });
  const projectCheck = (projectId) => ({
    project_id: projectId,
    active_claims: projectId === state.pageProjectId ? state.sourceClaims : [],
    pending_writes: projectId === 'deploy-b' ? state.pendingWrites : [],
    old_session_count: projectId === state.pageProjectId ? 3 : 1,
  });
  const rollbackPreview = () => {
    const ids = [...new Set([...state.deploymentProjectIds, state.pageProjectId])];
    const checks = ids.map(projectCheck);
    const hasClaims = state.nativeClaims.length > 0 || checks.some((item) => item.active_claims.length > 0);
    const hasPending = checks.some((item) => item.pending_writes.length > 0);
    return {
      management_source: 'page', page_state: state.mode,
      configuration_revision: state.revision, association_generation: state.generation,
      page_project_id: state.pageProjectId, page_project_in_deployment_scope: false,
      leaving_project_ids: [state.pageProjectId],
      migration_marker: {
        source: 'deployment', from_project_ids: ['deploy-a', 'deploy-b'], request_id: 'migration-request-7',
      },
      deployment: {
        organization_id: state.organizationId, project_ids: state.deploymentProjectIds,
        default_project_id: state.defaultProjectId, status_mapping_revision: 4, status_map: state.statusMap,
      },
      project_checks: checks,
      native_task_checks: {
        claimed: state.nativeClaims, unclaimed_bound_count: state.mode === 'disconnected' ? 2 : 0,
        session_count: state.mode === 'disconnected' ? 4 : 0,
      },
      default_status_changes: state.defaultStatusChanges,
      history: { configuration_audit_count: 12, old_sessions_preserved: true },
      rollback_available: !hasClaims && !hasPending,
      blocking: {
        active_claims: hasClaims, unconfirmed_pending_writes: hasPending,
        configuration_changed: false, deployment_scope_changed: false,
        status_mapping_changed: state.defaultStatusChanges.length > 0,
      },
    };
  };
  const fulfillJson = (route, data, status = 200) => route.fulfill({
    status, contentType: 'application/json', body: JSON.stringify({
      code: status === 200 ? 0 : status, message: status === 200 ? 'ok' : data,
      request_id: 'tb64-t13-http', data: status === 200 ? data : null,
    }),
  });

  await context.route('**/__qa/management-rollback', async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === 'active') reset('active');
    if (body.action === 'disconnected') {
      reset('disconnected');
      state.sourceClaims = [];
      state.pendingWrites = [];
      state.nativeClaims = [{
        task_id: longNativeTaskId, title: '隔离原生领取', stage: 'in_progress', assignee_agent_id: 'agt-native',
      }];
    }
    if (body.action === 'clear-source-claims') state.sourceClaims = [];
    if (body.action === 'fail-next-commit') state.failNextCommit = true;
    if (body.action === 'conflict-next-commit') state.conflictNextCommit = true;
    if (body.action === 'member') {
      reset('active');
      state.canManage = false;
    }
    if (body.action === 'unmigrated') {
      reset('active');
      state.migrated = false;
    }
    await fulfillJson(route, { ok: true });
  });

  await context.route('**/api/v1/meta/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/meta/instances')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        instances: [{ instance_id: 'instance-rollback-a', name: 'Isolated Rollback QA', gateway_endpoint: 'http://127.0.0.1' }],
        capabilities: { analyticsEnabled: false },
      }) });
      return;
    }
    if (path.endsWith('/meta/auth/verify')) { await fulfillJson(route, { valid: true, user }); return; }
    if (path.endsWith('/meta/team/list')) { await fulfillJson(route, { items: [teamView()], total: 1 }); return; }
    if (path.endsWith('/meta/team/get')) { await fulfillJson(route, teamView()); return; }
    if (path.endsWith('/meta/team-member/list')) {
      await fulfillJson(route, { items: [{
        id: 'member-rollback-a', team_id: 'team-rollback-a', user_id: user.user_id,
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
    if (path.endsWith('/teambition/admin/management-rollback/preview')) {
      state.previews += 1;
      previewAttempts += 1;
      if (!state.migrated || !state.canManage || state.managementSource !== 'page') {
        await fulfillJson(route, 'TB_MIGRATION_MARKER_REQUIRED', 409);
      } else {
        await fulfillJson(route, rollbackPreview());
      }
      return;
    }
    if (path.endsWith('/teambition/admin/management-rollback')) {
      commitAttempts += 1;
      state.commits.push(body);
      if (state.failNextCommit) {
        state.failNextCommit = false;
        await fulfillJson(route, 'TB_CONFIGURATION_WRITE_FAILED', 409);
        return;
      }
      if (state.conflictNextCommit) {
        state.conflictNextCommit = false;
        await fulfillJson(route, 'TB_CONFIGURATION_CHANGED', 409);
        return;
      }
      const previous = state.revision;
      const previousGeneration = state.generation;
      state.managementSource = 'deployment';
      state.configured = true;
      state.revision += 1;
      state.generation += 1;
      await fulfillJson(route, {
        management_source: 'deployment', task_source: 'teambition',
        configuration_revision: state.revision, previous_revision: previous,
        association_generation: state.generation, invalidated_association_generation: previousGeneration,
        organization_id: state.organizationId, project_ids: state.deploymentProjectIds,
        default_project_id: state.defaultProjectId, grants_removed: 0,
        session_handoff: {
          required: true, selection_required: true, historical_context_available: true,
          write_binding_policy: 'rebind_required',
        },
        audit: {
          request_id: body.request_id, instance_id: 'instance-rollback-a', team_id: 'team-rollback-a',
          memhub_user_id: user.user_id, action: 'rollback_management', organization_id: state.organizationId,
          project_id: state.defaultProjectId, result: 'applied', before_revision: previous,
          after_revision: state.revision, created_at: '2026-12-23T14:00:00.000Z',
        },
      });
      return;
    }
    if (path.endsWith('/teambition/status-mapping')) {
      const pageManaged = state.managementSource === 'page';
      await fulfillJson(route, {
        configured: state.configured, can_manage: state.canManage, management_source: state.managementSource,
        project_id: pageManaged ? state.pageProjectId : state.defaultProjectId,
        published: pageManaged, revision: pageManaged ? 4 : 0, status_map: state.statusMap,
        ...(pageManaged ? { deployment_status_map: state.statusMap, differences: [], invalid_defaults: [] } : {}),
      });
      return;
    }
    if (path.endsWith('/teambition/status-defaults')) {
      await fulfillJson(route, {
        configured: state.configured, can_manage: state.canManage,
        project_id: state.managementSource === 'page' ? state.pageProjectId : state.defaultProjectId,
        stages: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'].map((stage) => {
          const candidates = Object.entries(state.statusMap).filter(([, value]) => value === stage).map(([id]) => id);
          return {
            stage, candidates, default_status_id: null, default_effective: false,
            resolution: candidates.length === 1 ? 'unique_candidate' : candidates.length ? 'ambiguous' : 'unmapped',
          };
        }),
      });
      return;
    }
    await fulfillJson(route, 'TB_UPSTREAM_ERROR', 502);
  });

  const qa = async (action) => {
    await page.evaluate(async (actionName) => {
      await fetch('/__qa/management-rollback', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: actionName }),
      });
    }, action);
  };
  const openRollback = async () => {
    const entry = page.getByRole('button', { name: '恢复部署管理', exact: true });
    await entry.waitFor();
    await entry.click();
    await page.locator('.tb-management-rollback-modal').waitFor();
    await page.getByRole('heading', { name: '来源与恢复目标', exact: true }).waitFor();
  };
  const completeReview = async () => {
    const dialog = page.getByRole('dialog');
    const boxes = dialog.locator('.tb-management-rollback-check input[type="checkbox"]');
    for (let index = 0; index < await boxes.count(); index += 1) {
      const box = boxes.nth(index);
      if (!(await box.isChecked())) await box.check();
    }
    const reason = dialog.getByLabel('未决写入确认原因', { exact: true });
    if (await reason.count()) await reason.fill('已按 pending-request-b 回读，结果仍未知；保留原请求，不重发、不转投。');
    await dialog.getByRole('checkbox', { name: /我明确确认恢复部署管理/ }).check();
  };

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${base}/api/v1/meta/instances`);
  await page.evaluate((sessionUser) => {
    localStorage.setItem('tdai-panel.session', JSON.stringify({
      instanceId: 'instance-rollback-a', instanceName: 'Isolated Rollback QA', userKey: 'key-rollback-a', user: sessionUser,
    }));
    localStorage.setItem('tdai-memory.activeTeam.v1', 'team-rollback-a');
    localStorage.setItem('tdai-panel.onboarded.usr-rollback-a', '1');
  }, user);
  await page.goto(`${base}/#/team/task-source`);
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();

  await openRollback();
  check(await page.locator('[data-project-role="leaving"]').getByText(/存在阻止恢复部署管理的有效领取/).isVisible(), 'source-project claim is shown separately and blocks rollback');
  check(await page.locator('[data-project-role="restored"][data-project-id="deploy-b"]').getByText('pending-request-b', { exact: true }).first().isVisible(), 'restored-project pending write uses the real response shape');
  check(await page.locator('[data-project-role="restored"][data-project-id="deploy-b"]').getByText('confirmation-deploy-b-digest', { exact: true }).isVisible(), 'digest-bound confirmation ID is distinct from the original request ID');
  check(await page.locator('[data-project-role="restored"][data-project-id="deploy-b"]').getByText('pending-request-b-2', { exact: true }).isVisible(), 'a second pending request shares the same project confirmation without losing its own request ID');
  check(await page.locator('[data-project-role="restored"][data-project-id="deploy-b"]').getByText(/核对结果.*原请求结果仍无法确定/).isVisible(), 'pending reconciliation and its unknown impact are visible');
  check(await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).isDisabled(), 'active source claims disable submit');
  check(await page.getByText(/不会恢复已清除的个人授权/).first().isVisible(), 'cleared personal grants are explicitly not restored');
  await page.screenshot({ path: 'output/playwright/tb64/t13-rollback-active-blocked-desktop.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  check(state.commits.length === 0, 'cancel never submits rollback');

  await qa('clear-source-claims');
  await openRollback();
  await completeReview();
  await qa('fail-next-commit');
  await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).click();
  await page.getByText(/保存失败，最近有效配置和任务来源保持不变/).waitFor();
  check(state.managementSource === 'page' && state.revision === 7, 'write failure keeps the last valid page configuration');
  await qa('conflict-next-commit');
  await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).click();
  await page.getByText(/配置版本已变化，请刷新并重新核对全部影响/).waitFor();
  const refreshedPreview = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith('/teambition/admin/management-rollback/preview') && response.status() === 200
  );
  await page.getByRole('button', { name: '刷新并重新核对', exact: true }).click();
  await refreshedPreview;
  await page.getByRole('heading', { name: '默认状态变化', exact: true }).waitFor();
  check(await page.getByText('未设置', { exact: true }).first().isVisible(), 'nullable previous default status matches the server response');
  check(await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).isDisabled(), 'conflict refresh clears previous confirmations');
  await completeReview();
  await page.getByRole('heading', { name: '默认状态变化', exact: true }).evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: 'output/playwright/tb64/t13-rollback-review-desktop.png', fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).click();
  await page.getByText(/已恢复部署管理，默认项目 deploy-a/).waitFor();
  const commit = state.commits.at(-1);
  check(commit.expected_revision === 7, 'commit uses expected_revision from the actual HTTP route');
  check(commit.expected_default_project_id === 'deploy-a', 'commit pins the reviewed deployment default');
  check(JSON.stringify(commit.expected_status_map) === JSON.stringify({ start: 'todo', done: 'done' }), 'commit pins the full deployment status map');
  check(commit.expected_migration_request_id === 'migration-request-7', 'commit pins the migration marker request');
  check(JSON.stringify(commit.confirmed_project_ids) === JSON.stringify(['deploy-a', 'deploy-b', state.pageProjectId]), 'commit confirms the exact deployment-then-source project order required by 3ff2b65');
  check(commit.pending_write_confirmation_ids.length === 1 && commit.pending_write_confirmation_ids[0] === 'confirmation-deploy-b-digest' && commit.pending_write_confirmation_ids[0] !== 'pending-request-b' && commit.pending_write_reason.includes('不重发'), 'commit deduplicates the shared project confirmation ID and never substitutes either original request ID');
  check(commit.instance_id === undefined && commit.expected_configuration_revision === undefined, 'commit does not invent unsupported HTTP fields');
  check(await page.getByText('由部署配置管理', { exact: true }).isVisible(), 'successful rollback refreshes management status');

  await qa('disconnected');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();
  await openRollback();
  check(await page.getByText(longNativeTaskId, { exact: true }).isVisible(), 'post-disconnect native claim is visible');
  check(await page.getByText(/新增原生领取阻止恢复部署管理/).isVisible(), 'post-disconnect native claim blocks rollback');
  check(await page.getByRole('button', { name: '确认恢复部署管理', exact: true }).isDisabled(), 'native claim disables submit');
  const mobile = await page.evaluate(() => {
    const dialog = document.querySelector('.tb-management-rollback-modal').getBoundingClientRect();
    const native = document.querySelector('.tb-management-rollback-native');
    return {
      left: dialog.left, right: dialog.right, viewport: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      nativeClient: native.clientWidth, nativeScroll: native.scrollWidth,
    };
  });
  check(mobile.left >= 0 && mobile.right <= mobile.viewport && mobile.documentWidth <= mobile.viewport, '390px rollback dialog has no page overflow');
  check(mobile.nativeScroll <= mobile.nativeClient, '390px long native task ID wraps inside its container');
  await page.locator('.tb-management-rollback-native').evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: 'output/playwright/tb64/t13-rollback-disconnected-native-mobile.png', fullPage: true, animations: 'disabled' });

  await qa('member');
  await page.reload();
  await page.getByText('你可以查看团队任务来源，但只有团队所有者或管理员可以验证候选项目。', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '恢复部署管理', exact: true }).count() === 0, 'ordinary members have no rollback entry');
  await qa('unmigrated');
  await page.reload();
  await page.getByRole('heading', { name: '任务来源', exact: true }).waitFor();
  await page.waitForTimeout(250);
  check(await page.getByRole('button', { name: '恢复部署管理', exact: true }).count() === 0, 'unmigrated page teams have no rollback entry');

  return {
    checks,
    fixture: '3ff2b65 stable HTTP fields plus f544177 pending-confirmation response shape; isolated browser mocks only',
    commits: commitAttempts,
    previews: previewAttempts,
    screenshots: [
      'output/playwright/tb64/t13-rollback-active-blocked-desktop.png',
      'output/playwright/tb64/t13-rollback-review-desktop.png',
      'output/playwright/tb64/t13-rollback-disconnected-native-mobile.png',
    ],
  };
}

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
    display_name: 'Activation Admin',
    status: 'active',
    created_at: '2026-12-23T00:00:00.000Z',
    updated_at: '2026-12-23T00:00:00.000Z',
    user_type: 'user',
  };
  const team = {
    team_id: 'team-a',
    name: 'Isolated Activation QA',
    description: 'Browser-only first activation fixture.',
    owner_user_id: user.user_id,
    status: 'active',
    created_at: user.created_at,
    updated_at: user.updated_at,
    metadata_json: '{}',
  };
  const secondTeam = {
    ...team,
    team_id: 'team-b',
    name: 'Second Activation QA',
  };
  const project = {
    id: 'project-a',
    organization_id: 'org-a',
    name: '业务设计工作台',
    unique_id_prefix: 'P',
  };
  const confirmedCandidate = () => ({
    candidate_id: 'candidate-activation',
    version: 1,
    status: 'confirmed',
    project,
    requested_organization_id: 'org-a',
    created_at: '2026-12-23T01:00:00.000Z',
    expires_at: '2026-12-23T01:05:00.000Z',
    validated_at: '2026-12-23T01:01:00.000Z',
    failure: null,
  });
  const claimedTask = {
    task_id: 'task-native-claimed-6b29e46cd7dbd71808c01c0f6b29e46cd7dbd71808c01c0f',
    title: '进行中的原生任务',
    stage: 'in_progress',
    assignee_agent_id: 'agent-a',
    session_ids: ['session-1'],
  };
  const state = {
    canManage: true,
    configured: false,
    connected: false,
    candidate: confirmedCandidate(),
    claims: [claimedTask],
    activationFailure: null,
    activationAttempts: 0,
    previewCount: 0,
    holdPreview: false,
    previewStarted: null,
    previewGate: null,
    configurationRevision: 0,
  };
  const managementStatus = () => ({
    configured: state.configured,
    connected: state.connected,
    oauth_available: true,
    can_manage: state.canManage,
    management_source: state.configured ? 'page' : 'none',
    default_project_id: state.configured ? project.id : null,
    candidate: state.canManage ? state.candidate : null,
    ...(state.configured ? {
      configuration_revision: state.configurationRevision,
      project,
    } : {}),
  });
  const preview = () => ({
    configuration_revision: 0,
    management_source: 'none',
    project,
    default_project_id: project.id,
    status_map: { doing: 'in_progress' },
    native_tasks: {
      total: 2,
      claimed: state.claims,
      unclaimed_bound: [{
        task_id: 'task-native-history',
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
        { task_id: claimedTask.task_id, agent_id: 'agent-a', user_id: user.user_id, session_id: 'session-1' },
        { task_id: 'task-native-history', agent_id: 'agent-a', user_id: user.user_id, session_id: 'session-2' },
      ],
    },
    impact: {
      native_task_entry: 'hidden',
      native_task_writes: 'rejected',
      default_project_id: project.id,
      allowed_project_ids: [project.id],
      history: 'preserved',
      member_authorization: 'each_member_separately',
    },
  });
  const fulfillJson = (route, data, status = 200) => route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify({
      code: status === 200 ? 0 : status,
      message: status === 200 ? 'ok' : data.message,
      request_id: 'tb64-activation-web-qa',
      data: status === 200 ? data : (data.data ?? null),
    }),
  });

  await context.route('**/__qa/activation', async (route) => {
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
      await fulfillJson(route, { items: [team, secondTeam], total: 2 });
      return;
    }
    if (path.endsWith('/meta/team/get')) {
      await fulfillJson(route, body.team_id === secondTeam.team_id ? secondTeam : team);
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
      await fulfillJson(route, {
        ...managementStatus(),
        ...(body.team_id === secondTeam.team_id ? { candidate: null } : {}),
      });
      return;
    }
    if (path.endsWith('/teambition/admin/activation/preview')) {
      check(body.candidate_id === 'candidate-activation' && body.version === 1, 'preview uses the confirmed candidate version');
      state.previewCount += 1;
      if (state.holdPreview) {
        state.holdPreview = false;
        state.previewStarted?.();
        await new Promise((resolve) => {
          state.previewGate = resolve;
        });
      }
      await fulfillJson(route, preview());
      return;
    }
    if (path.endsWith('/teambition/admin/activation/activate')) {
      check(body.candidate_id === 'candidate-activation' && body.version === 1, 'activation uses the confirmed candidate version');
      check(body.expected_revision === 0, 'activation uses the preview configuration revision');
      state.activationAttempts += 1;
      if (state.activationFailure) {
        const message = state.activationFailure === 'write'
          ? 'TB_CONFIGURATION_WRITE_FAILED'
          : 'TB_CONFIGURATION_CHANGED';
        await fulfillJson(route, {
          message,
          data: message === 'TB_CONFIGURATION_CHANGED' ? { current_revision: 1 } : {},
        }, 409);
        return;
      }
      state.configured = true;
      state.connected = false;
      state.configurationRevision = 1;
      state.candidate = null;
      await fulfillJson(route, {
        configuration_revision: 1,
        management_source: 'page',
        previous_revision: 0,
        project: { id: project.id, organization_id: project.organization_id },
        default_project_id: project.id,
        allowed_project_ids: [project.id],
        audit: {
          request_id: 'activation-request-1',
          action: 'activate',
          result: 'applied',
          before_revision: 0,
          after_revision: 1,
        },
      });
      return;
    }
    if (path.endsWith('/teambition/status-defaults')) {
      await fulfillJson(route, {
        configured: state.configured,
        can_manage: state.canManage,
        project_id: state.configured ? project.id : null,
        stages: state.configured ? [
          ['backlog', []],
          ['todo', ['start']],
          ['in_progress', ['doing']],
          ['in_review', []],
          ['done', ['done']],
          ['cancelled', ['cancelled']],
        ].map(([stage, candidates]) => ({
          stage,
          candidates,
          default_status_id: null,
          default_effective: false,
          resolution: candidates.length === 1 ? 'unique_candidate' : candidates.length ? 'ambiguous' : 'unmapped',
        })) : [],
      });
      return;
    }
    if (path.endsWith('/teambition/status')) {
      await fulfillJson(route, {
        configured: state.configured,
        connected: state.connected,
        ...(state.configured ? { default_project_id: project.id } : {}),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 404, message: `unsupported QA route: ${path}`, data: null }),
    });
  });

  const updateFixture = async (patch) => {
    await page.evaluate(async (value) => {
      await fetch('/__qa/activation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    }, patch);
  };
  const beginHeldPreview = async () => {
    let notifyStarted;
    const started = new Promise((resolve) => {
      notifyStarted = resolve;
    });
    state.previewStarted = notifyStarted;
    await updateFixture({ holdPreview: true });
    await page.getByRole('button', { name: '预览首次激活', exact: true }).click();
    await started;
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
  await page.goto(`${base}/#/team/task-source`);
  await page.getByRole('button', { name: '预览首次激活', exact: true }).click();
  const modal = page.locator('.tb-activation-modal');
  await modal.getByRole('heading', { name: '确认首次激活', exact: true }).waitFor();
  check(await modal.getByRole('heading', { name: '业务设计工作台', exact: true }).isVisible(), 'preview highlights the actual project name');
  check(await modal.getByRole('region', { name: '激活项目', exact: true }).getByText('project-a', { exact: true }).isVisible(), 'preview highlights the actual project ID');
  check(await modal.getByText('进行中的原生任务', { exact: true }).isVisible(), 'preview lists the blocking native claim');
  check(await modal.getByText('请先完成或释放 1 项有效原生领取', { exact: true }).isVisible(), 'blocking reason is next to activation');
  const confirm = modal.getByRole('button', { name: '确认激活并切换', exact: true });
  check(await confirm.isDisabled(), 'active native claims disable activation');
  check(state.activationAttempts === 0, 'blocked preview never submits activation');
  await page.screenshot({
    path: 'output/playwright/tb64/activation-preview-blocked-desktop.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const longClaimedId = modal.getByText(claimedTask.task_id, { exact: true });
  await longClaimedId.scrollIntoViewIfNeeded();
  const longIdLayout = await longClaimedId.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = element.getBoundingClientRect();
    const bodyRect = element.closest('.tea-dialog__body').getBoundingClientRect();
    return {
      lineCount: range.getClientRects().length,
      fitsBody: rect.left >= bodyRect.left && rect.right <= bodyRect.right,
      overflows: element.scrollWidth > element.clientWidth,
    };
  });
  check(longIdLayout.lineCount > 1 && longIdLayout.fitsBody && !longIdLayout.overflows, 'long native task ID wraps without horizontal overflow');
  const disabledReason = modal.locator('.tb-activation-disabled-reason');
  const reasonBox = await disabledReason.boundingBox();
  const mobileCancel = modal.getByRole('button', { name: '取消激活', exact: true });
  const cancelBox = await mobileCancel.boundingBox();
  const reasonOverflow = await disabledReason.evaluate((element) => ({
    horizontal: element.scrollWidth > element.clientWidth,
    vertical: element.scrollHeight > element.clientHeight,
  }));
  check(reasonBox && cancelBox && reasonBox.width > cancelBox.width * 1.8 && reasonBox.y + reasonBox.height <= cancelBox.y, 'mobile blocking reason occupies its own readable row');
  check(!reasonOverflow.horizontal && !reasonOverflow.vertical, 'mobile blocking reason is not clipped');
  check(await confirm.isDisabled(), 'mobile blocking state keeps activation disabled');
  await page.screenshot({
    path: 'output/playwright/tb64/activation-preview-blocked-mobile.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await modal.getByRole('button', { name: '取消激活', exact: true }).click();
  await modal.waitFor({ state: 'detached' });
  check(state.configured === false && state.candidate.status === 'confirmed', 'cancel preserves the native source and confirmed candidate');

  await updateFixture({ canManage: false });
  await page.reload();
  await page.getByText('你可以查看团队任务来源，但只有团队所有者或管理员可以验证候选项目。', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '预览首次激活', exact: true }).count() === 0, 'member cannot preview or activate the candidate');
  await updateFixture({ canManage: true, claims: [] });
  await page.reload();
  await beginHeldPreview();
  await page.reload();
  const refreshedPreview = page.getByRole('button', { name: '预览首次激活', exact: true });
  await refreshedPreview.waitFor();
  check(await refreshedPreview.isEnabled(), 'refresh during preview clears the pending action');
  check(typeof state.previewGate === 'function', 'held preview remains in flight during refresh');
  state.previewGate();

  await beginHeldPreview();
  await page.getByRole('button', { name: /Isolated Activation QA team-a/ }).click();
  await page.getByText('Second Activation QA', { exact: true }).last().click();
  await page.getByRole('button', { name: /Second Activation QA team-b/ }).waitFor();
  check(await page.getByRole('button', { name: '预览首次激活', exact: true }).count() === 0, 'other team does not inherit the pending candidate');
  await page.getByRole('button', { name: /Second Activation QA team-b/ }).click();
  await page.getByText('Isolated Activation QA', { exact: true }).last().click();
  const returnedPreview = page.getByRole('button', { name: '预览首次激活', exact: true });
  await returnedPreview.waitFor();
  check(await returnedPreview.isEnabled(), 'switching teams aborts the old preview without retaining pending state');
  state.previewGate();

  await page.getByRole('button', { name: '预览首次激活', exact: true }).click();
  await modal.getByRole('heading', { name: '确认首次激活', exact: true }).waitFor();
  await modal.getByText('未领取任务与历史绑定不阻止激活。', { exact: true }).waitFor();
  check(await confirm.isEnabled(), 'preview without active claims enables activation');
  check(await modal.getByText('只有历史绑定的任务', { exact: true }).isVisible(), 'historical binding remains visible without blocking');
  await page.screenshot({
    path: 'output/playwright/tb64/activation-preview-ready-desktop.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileDialog = await modal.boundingBox();
  const mobileConfirm = await confirm.boundingBox();
  check(mobileDialog && Math.abs(mobileDialog.x - 16) < 1 && Math.abs(mobileDialog.x + mobileDialog.width - 374) < 1, 'activation modal has 16px mobile margins');
  check(mobileDialog && mobileDialog.y >= 16 && 844 - (mobileDialog.y + mobileDialog.height) >= 16, 'activation modal preserves mobile top and bottom spacing');
  check(mobileDialog && mobileConfirm && mobileConfirm.y + mobileConfirm.height <= mobileDialog.y + mobileDialog.height - 16, 'activation action stays inside the mobile dialog with bottom padding');
  const confirmWidth = await confirm.evaluate((element) => getComputedStyle(element).width);
  const cancelWidth = await modal.getByRole('button', { name: '取消激活', exact: true }).evaluate((element) => getComputedStyle(element).width);
  check(mobileDialog && parseFloat(confirmWidth) > parseFloat(cancelWidth) * 1.8, 'mobile confirmation occupies its own full-width row');
  check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'activation page has no mobile horizontal overflow');
  await page.screenshot({
    path: 'output/playwright/tb64/activation-preview-ready-mobile.png',
    animations: 'disabled',
  });
  const modalBody = modal.locator('.tea-dialog__body');
  await modalBody.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const scrollState = await modalBody.evaluate((element) => ({
    top: element.scrollTop,
    remaining: element.scrollHeight - element.clientHeight - element.scrollTop,
  }));
  check(scrollState.top > 0 && Math.abs(scrollState.remaining) <= 1, 'activation body actually scrolls to the session impact');
  const lastSession = modal.getByText('session-2', { exact: true }).last();
  await lastSession.scrollIntoViewIfNeeded();
  const sessionBox = await lastSession.boundingBox();
  const footerBox = await modal.locator('.tea-dialog__footer').boundingBox();
  const bodyBox = await modalBody.boundingBox();
  check(sessionBox && bodyBox && sessionBox.y >= bodyBox.y && sessionBox.y + sessionBox.height <= bodyBox.y + bodyBox.height, 'last session is visible within the scrolled body');
  check(sessionBox && footerBox && sessionBox.y + sessionBox.height <= footerBox.y, 'session impact is not covered by activation actions');
  await page.screenshot({
    path: 'output/playwright/tb64/activation-preview-ready-mobile-scrolled.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await updateFixture({ activationFailure: 'write' });
  await confirm.click();
  await modal.getByText('保存失败，原任务来源保持不变。', { exact: true }).waitFor();
  check(state.configured === false && state.activationAttempts === 1, 'write failure preserves the original source');
  await updateFixture({ activationFailure: 'conflict' });
  await confirm.click();
  await modal.getByText('配置版本已变化，请重新预览后再确认。', { exact: true }).waitFor();
  check(state.configured === false && state.activationAttempts === 2, 'revision conflict preserves the original source');
  await updateFixture({ activationFailure: null });
  await confirm.click();
  await page.getByText('已激活 project-a，配置版本 1，请求编号 activation-request-1。', { exact: true }).waitFor();
  check(state.activationAttempts === 3 && state.configurationRevision === 1, 'successful activation persists revision one');
  await page.getByText('Teambition · project-a', { exact: true }).waitFor();
  check(await page.getByText('Teambition · project-a', { exact: true }).isVisible(), 'next management read shows the active project');
  check(await page.getByText('页面管理', { exact: true }).isVisible(), 'next management read shows page ownership');
  check(await page.getByRole('button', { name: '预览首次激活', exact: true }).count() === 0, 'active page hides first activation');
  check(await page.getByRole('button', { name: '验证候选项目', exact: true }).count() === 0, 'page-managed team does not offer unsupported replacement');

  await page.goto(`${base}/#/`);
  await page.getByRole('button', { name: '连接', exact: true }).waitFor();
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'next workbench read hides native task creation');
  check(await page.getByText('未授权', { exact: true }).isVisible(), 'candidate authorization is not reused as member authorization');

  return {
    checks,
    fixture: 'real React task source and workbench with isolated activation API',
    screenshots: [
      'output/playwright/tb64/activation-preview-blocked-desktop.png',
      'output/playwright/tb64/activation-preview-blocked-mobile.png',
      'output/playwright/tb64/activation-preview-ready-desktop.png',
      'output/playwright/tb64/activation-preview-ready-mobile.png',
      'output/playwright/tb64/activation-preview-ready-mobile-scrolled.png',
    ],
  };
}

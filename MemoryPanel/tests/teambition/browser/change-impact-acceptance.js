// Playwright CLI run-code acceptance for T09. Use change-impact-acceptance.sh.
async (page) => {
  const base = 'http://127.0.0.1:5199';
  const checks = [];
  const requests = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const user = {
    user_id: 'usr-t09-admin',
    auth_provider: 'user_key',
    external_id: 't09-admin',
    username: 't09-admin',
    display_name: 'T09 Admin',
    status: 'active',
    user_type: 'system_admin',
    created_at: '2026-12-22T00:00:00.000Z',
    updated_at: '2026-12-22T00:00:00.000Z',
  };
  const teams = ['a', 'b'].map((suffix) => ({
    team_id: `team-t09-${suffix}`,
    name: `T09 isolated team ${suffix.toUpperCase()}`,
    description: 'Isolated change-impact browser acceptance',
    owner_user_id: user.user_id,
    status: 'active',
    created_at: user.created_at,
    updated_at: user.updated_at,
    metadata_json: '{}',
  }));
  const taskId = `task-tb-${'1'.repeat(32)}`;
  const historicalTaskId = `task-tb-${'2'.repeat(32)}`;
  const confirmationId = 'a'.repeat(64);
  const state = { preview: 'unknown', confirm: 'success', disconnect: 'success', disconnected: {} };
  const pendingOperation = {
    request_id: 'req-original-comment-unknown',
    operation: 'comment',
    task_id: taskId,
    agent_id: 'agent-t09-a',
    user_id: user.user_id,
    state: 'indeterminate',
    updated_at: '2026-12-22T05:40:00.000Z',
    reconciliation: { state: 'unknown', reason: 'still_indeterminate' },
  };
  const reconciledOperations = [
    {
      request_id: 'req-original-update-applied',
      operation: 'update',
      task_id: taskId,
      agent_id: 'agent-t09-a',
      user_id: user.user_id,
      state: 'applied',
      updated_at: '2026-12-22T05:39:00.000Z',
      reconciliation: { state: 'verified' },
    },
    {
      request_id: 'req-original-complete-failed',
      operation: 'complete',
      task_id: taskId,
      agent_id: 'agent-t09-a',
      user_id: user.user_id,
      state: 'failed',
      updated_at: '2026-12-22T05:38:00.000Z',
      reconciliation: { state: 'verified', reason: 'definite_failure' },
    },
  ];
  const makePreview = (projectId) => {
    const blocked = state.preview === 'blocked';
    const empty = state.preview === 'multi';
    const claim = {
      task_id: taskId,
      external_id: 'TB-101',
      agent_id: 'agent-t09-a',
      user_id: user.user_id,
      state: 'claimed',
      claimed_at: '2026-12-22T05:30:00.000Z',
      updated_at: '2026-12-22T05:30:00.000Z',
    };
    const pending = state.preview === 'unknown' ? [pendingOperation] : [];
    const reconciled = state.preview === 'unknown' ? reconciledOperations : [];
    return {
      project: { id: projectId, organization_id: 'org-t09' },
      allowed_project_ids: empty ? ['project-t09-a', 'project-t09-b'] : [projectId],
      tasks: {
        total: empty ? 0 : 2,
        items: empty ? [] : [
          {
            task_id: taskId,
            external_id: 'TB-101',
            project_id: projectId,
            legacy_task_ids: ['task-legacy-t09-very-long-identifier-0000000001'],
            links: [
              { user_id: user.user_id, agent_id: 'agent-t09-a', bound_at: '2026-12-22T05:20:00.000Z' },
              { user_id: 'usr-t09-member', agent_id: 'agent-t09-member', bound_at: '2026-12-22T05:21:00.000Z' },
            ],
            sessions: [{
              user_id: user.user_id,
              agent_id: 'agent-t09-a',
              session_id: 'session-t09-0000000000000000000000000000000000000001',
              bound_at: '2026-12-22T05:20:00.000Z',
              last_seen_at: '2026-12-22T05:41:00.000Z',
            }],
            claims: blocked ? [claim] : [],
            other_team_active_claims: 2,
            pending_operations: pending,
          },
          {
            task_id: historicalTaskId,
            external_id: 'TB-102',
            project_id: projectId,
            legacy_task_ids: [],
            links: [],
            sessions: [{
              user_id: 'usr-t09-member',
              agent_id: 'agent-t09-member',
              session_id: 'session-t09-history-0000000000000000000000000002',
              bound_at: '2026-12-22T05:22:00.000Z',
              last_seen_at: '2026-12-22T05:42:00.000Z',
            }],
            claims: [],
            other_team_active_claims: 0,
            pending_operations: [],
          },
        ],
      },
      claims: {
        blocking: blocked,
        items: blocked ? [claim] : [],
        other_team_active_count: empty ? 0 : 2,
      },
      pending_operations: { total: pending.length, items: pending },
      reconciled_operations: { total: reconciled.length, items: reconciled },
      confirmation: {
        id: blocked ? 'b'.repeat(64) : empty ? 'c'.repeat(64) : confirmationId,
        project_id: projectId,
        required: pending.length > 0,
        allowed: !blocked,
        reason_required: pending.length > 0,
        state_digest: '1'.repeat(64),
        claim_digest: '2'.repeat(64),
        pending_digest: '3'.repeat(64),
        issued_at: '2026-12-22T05:45:00.000Z',
      },
      untrusted_content: true,
    };
  };
  const fulfill = (route, data, status = 200) => route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify({
      code: status === 200 ? 0 : status,
      message: status === 200 ? 'ok' : data.message,
      request_id: 'tb64-t09-web-qa',
      data: status === 200 ? data : (data.data ?? null),
    }),
  });
  const projectForTeam = (teamId) => teamId === 'team-t09-b' ? 'project-t09-b' : 'project-t09-a';
  const contrastRatio = (foreground, background) => {
    const channels = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
    const luminance = (color) => {
      const values = channels(color).map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
    };
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };

  await page.addInitScript(({ user, teams }) => {
    localStorage.setItem('tdai-panel.session', JSON.stringify({
      instanceId: 'instance-t09',
      instanceName: 'T09 isolated instance',
      userKey: 'isolated-not-a-real-credential',
      user,
    }));
    localStorage.setItem('tdai-memory.activeTeam.v1', teams[0].team_id);
    localStorage.setItem(`tdai-panel.onboarded.${user.user_id}`, '1');
  }, { user, teams });
  await page.context().route('**/api/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.method() === 'POST' ? request.postDataJSON() : {};
    if (path.endsWith('/meta/instances')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instances: [{ instance_id: 'instance-t09', name: 'T09 isolated instance', gateway_endpoint: base }],
          capabilities: { analyticsEnabled: false },
        }),
      });
      return;
    }
    if (path.endsWith('/meta/auth/verify')) return fulfill(route, { valid: true, user });
    if (path.endsWith('/meta/team/list')) return fulfill(route, { items: teams, total: 2 });
    if (path.endsWith('/meta/team-member/list')) {
      return fulfill(route, {
        items: [{
          id: `member-${body.team_id}`,
          team_id: body.team_id,
          user_id: user.user_id,
          role: 'admin',
          status: 'active',
          joined_at: user.created_at,
        }],
        total: 1,
      });
    }
    if (path.endsWith('/meta/agent/list')) return fulfill(route, { items: [], total: 0 });
    if (path.endsWith('/agent-overview/bootstrap')) return fulfill(route, { counts: {} });
    if (path.endsWith('/teambition/admin/status')) {
      const projectId = projectForTeam(body.team_id);
      if (state.disconnected[body.team_id]) {
        return fulfill(route, {
          configured: false,
          connected: false,
          oauth_available: true,
          can_manage: true,
          management_source: 'none',
          default_project_id: null,
          configuration_revision: 4,
          candidate: null,
          project: null,
        });
      }
      return fulfill(route, {
        configured: true,
        connected: true,
        oauth_available: true,
        can_manage: true,
        management_source: 'page',
        default_project_id: projectId,
        configuration_revision: 3,
        candidate: null,
        project: { id: projectId, organization_id: 'org-t09', name: 'Current project', unique_id_prefix: 'T09' },
      });
    }
    if (path.endsWith('/teambition/status-defaults')) {
      return fulfill(route, { configured: false, can_manage: true, project_id: null, stages: [] });
    }
    if (path.endsWith('/teambition/admin/change/preview')) {
      requests.push({ path, body });
      if (state.preview === 'multi' && !body.project_id) {
        return fulfill(route, {
          message: 'TB_CHANGE_PROJECT_AMBIGUOUS',
          data: { allowed_project_ids: ['project-t09-a', 'project-t09-b'] },
        }, 409);
      }
      return fulfill(route, makePreview(body.project_id || projectForTeam(body.team_id)));
    }
    if (path.endsWith('/teambition/admin/change/confirm')) {
      const requestId = request.headers()['x-request-id'];
      requests.push({ path, body, requestId });
      if (state.confirm === 'stale') {
        state.confirm = 'success';
        return fulfill(route, {
          message: 'TB_CHANGE_STATE_CHANGED',
          data: { current_state_digest: '4'.repeat(64) },
        }, 409);
      }
      if (state.confirm === 'claim') {
        state.confirm = 'success';
        return fulfill(route, { message: 'TB_CHANGE_CLAIMS_ACTIVE' }, 409);
      }
      const preview = makePreview(body.project_id);
      return fulfill(route, {
        confirmation_id: body.confirmation_id,
        request_id: requestId,
        instance_id: 'instance-t09',
        team_id: body.team_id,
        user_id: user.user_id,
        project_id: body.project_id,
        reason: body.reason ?? null,
        state_digest: preview.confirmation.state_digest,
        claim_digest: preview.confirmation.claim_digest,
        pending_digest: preview.confirmation.pending_digest,
        pending_operations: preview.pending_operations.items.map((item) => ({
          request_id: item.request_id,
          operation: item.operation,
          task_id: item.task_id,
          state: item.state,
        })),
        task_source_unchanged: true,
        confirmed_at: '2026-12-22T05:46:00.000Z',
      });
    }
    if (path.endsWith('/teambition/admin/change/disconnect')) {
      const requestId = request.headers()['x-request-id'];
      requests.push({ path, body, requestId });
      if (state.disconnect === 'unknown') {
        await route.abort('failed');
        return;
      }
      state.disconnected[body.team_id] = true;
      return fulfill(route, {
        configuration_revision: body.expected_revision + 1,
        previous_revision: body.expected_revision,
        management_source: 'page',
        task_source: 'native',
        project: { id: body.project_id, organization_id: 'org-t09' },
        association_generation: 5,
        invalidated_association_generation: 4,
        grants_removed: 2,
        session_handoff: {
          required: true,
          selection_required: true,
          historical_context_available: true,
          write_binding_policy: 'rebind_required',
        },
        audit: { request_id: requestId, result: 'applied' },
      });
    }
    return fulfill(route, { message: 'UNEXPECTED_ISOLATED_REQUEST', data: { path, body } }, 404);
  });

  await page.goto(`${base}/#/team/task-source`);
  const openButton = page.getByRole('button', { name: '预览变更影响', exact: true });
  await openButton.waitFor();
  await openButton.click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('heading', { name: '预览变更影响', exact: true }).waitFor();
  await modal.getByText('req-original-comment-unknown', { exact: true }).first().waitFor();
  check(await modal.getByText('TB-101', { exact: true }).isVisible(), 'affected tasks are visible');
  check(await modal.getByText('历史关联 2 · 会话 1', { exact: true }).isVisible(), 'historical links and sessions are visible');
  check(await modal.getByText('其他团队有效领取 2 项，仅展示数量，不阻止离开。', { exact: true }).isVisible(), 'other teams are count-only');
  check(await modal.getByText(confirmationId, { exact: true }).count() === 0, 'preview credential is not exposed');
  const confirmationSection = modal.locator('.tb-change-impact-confirmation');
  await confirmationSection.getByText('本次仅确认以下 1 条仍未知的原请求', { exact: true }).waitFor();
  check(await confirmationSection.getByText('req-original-comment-unknown', { exact: true }).count() === 1, 'confirmation scope lists the unknown original request');
  check(await confirmationSection.getByText('req-original-update-applied', { exact: true }).count() === 0, 'verified applied request is excluded from confirmation scope');
  check(await confirmationSection.getByText('req-original-complete-failed', { exact: true }).count() === 0, 'verified failed request is excluded from confirmation scope');
  check(await confirmationSection.getByRole('checkbox', { name: /仅上述列出的 1 条原请求结果仍未知/ }).count() === 1, 'acknowledgement names the exact unknown-record scope');
  const operationNames = await modal.locator('.tb-change-impact-record-heading strong').allTextContents();
  check(operationNames.includes('发表评论') && operationNames.includes('修改任务') && operationNames.includes('Agent 验收'), 'operations use established Chinese business labels');
  check(!operationNames.some((name) => ['comment', 'update', 'complete'].includes(name)), 'raw English operation names are not shown in the mixed result list');
  const localizedPreviewTime = await page.evaluate(() => new Date('2026-12-22T05:45:00.000Z').toLocaleString('zh-CN'));
  check((await modal.textContent()).includes(localizedPreviewTime), 'preview time uses the existing locale convention');
  const confirmButton = modal.getByRole('button', { name: '确认未知写入，不变更来源', exact: true });
  check(await confirmButton.isDisabled(), 'unknown writes require a reason and explicit acknowledgement');
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).fill('Teambition 回读仍不可用；保留原请求，后续变更由 T10/T11 执行。');
  await modal.getByRole('checkbox').check();
  check(await confirmButton.isEnabled(), 'reason and acknowledgement enable confirmation');
  await confirmButton.click();
  const successText = '已记录确认，任务来源未变更；仅 1 条指定原请求仍未知。';
  await modal.getByText(successText, { exact: true }).waitFor();
  check(await modal.getByText(successText, { exact: true }).count() === 1, 'success is announced once at the top');
  check(await modal.getByText(/已成功/).count() === 0, 'unknown writes are never described as successful');
  check(await modal.getByRole('button', { name: '记录预览确认', exact: true }).count() === 0, 'footer does not repeat the success state');
  check(await modal.getByRole('button', { name: '重新预览', exact: true }).isVisible(), 'successful acknowledgement still allows a fresh preview');
  check(await modal.getByText('req-original-comment-unknown', { exact: true }).isVisible(), 'original request id remains visible');
  check(await modal.getByText('原目标项目', { exact: true }).isVisible(), 'original target remains in the audit result');
  const successAlert = modal.locator('.tea-alert--success');
  const colors = await successAlert.evaluate((element) => ({
    foreground: getComputedStyle(element.querySelector('.tea-alert__info')).color,
    background: getComputedStyle(element).backgroundColor,
  }));
  check(contrastRatio(colors.foreground, colors.background) >= 4.5, 'success text meets contrast against its pale background');
  const confirmRequests = requests.filter((item) => item.path.endsWith('/confirm'));
  check(confirmRequests.length === 1, 'only one acknowledgement request is sent');
  check(confirmRequests[0].body.confirmation_id === confirmationId, 'internal preview credential is still passed to the API');
  check(confirmRequests[0].body.project_id === 'project-t09-a', 'confirmation preserves the original project');
  check(!Object.hasOwn(confirmRequests[0].body, 'request_id'), 'original write is not replayed in the confirmation body');
  check(requests.every((item) => !/activate|disconnect|replace/.test(item.path)), 'preview and confirmation never change the task source');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const desktopBody = await modal.locator('.tea-dialog__body').evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  check(desktopBody.scrollHeight > desktopBody.clientHeight, 'desktop body scrolls independently');
  check(await modal.locator('.tea-dialog__footer').isVisible(), 'desktop footer remains visible');
  await page.screenshot({ path: 'output/playwright/tb64/t09-change-impact-desktop.png', animations: 'disabled' });

  await modal.getByRole('button', { name: '重新预览', exact: true }).click();
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  const dialogBox = await modal.boundingBox();
  check(dialogBox && Math.abs(dialogBox.x - 16) < 1 && Math.abs(dialogBox.x + dialogBox.width - 374) < 1, '390px dialog retains 16px side margins');
  const contentWidth = await modal.locator('.tb-change-impact-content').evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  check(contentWidth.client === contentWidth.scroll, 'long identifiers wrap without horizontal overflow');
  await modal.locator('.tea-dialog__body').evaluate((element) => { element.scrollTop = element.scrollHeight; });
  check(await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).isVisible(), 'mobile reason input is reachable');
  check(await modal.locator('.tea-dialog__footer').isVisible(), 'mobile footer remains visible after scrolling');
  await page.screenshot({ path: 'output/playwright/tb64/t09-change-impact-mobile-390.png', animations: 'disabled' });

  state.preview = 'blocked';
  state.confirm = 'claim';
  await modal.getByRole('button', { name: '重新预览', exact: true }).click();
  await modal.getByText('本团队有 1 项有效领取，必须先完成或释放。管理员确认不能绕过。', { exact: true }).waitFor();
  const blockedButton = modal.getByRole('button', { name: '记录预览确认', exact: true });
  check(await blockedButton.isDisabled(), 'own-team active claim disables confirmation');
  check(await modal.getByRole('textbox').count() === 0, 'claim blocker cannot be bypassed with an unknown-write reason');
  check(requests.filter((item) => item.path.endsWith('/confirm')).length === 1, 'blocked preview sends no confirmation');

  state.preview = 'unknown';
  state.confirm = 'stale';
  await modal.getByRole('button', { name: '重新预览', exact: true }).click();
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).fill('过期预览核验');
  await modal.getByRole('checkbox').check();
  await confirmButton.click();
  await modal.getByText('项目版本、领取或在途状态已变化，本次预览已过期，请重新预览。', { exact: true }).waitFor();
  check(await modal.getByText(successText, { exact: true }).count() === 0, 'stale confirmation cannot show success');
  await modal.getByRole('button', { name: '重新预览', exact: true }).click();
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).waitFor();
  check(await modal.getByText('项目版本、领取或在途状态已变化，本次预览已过期，请重新预览。', { exact: true }).count() === 0, 'refresh clears the expired basis');

  state.confirm = 'claim';
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).fill('确认期间领取变化');
  await modal.getByRole('checkbox').check();
  await confirmButton.click();
  await modal.getByText('本团队仍有有效领取，确认已被拒绝。请重新预览并完成或释放领取。', { exact: true }).waitFor();
  check(await modal.getByText(successText, { exact: true }).count() === 0, 'claim conflict cannot show success');
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click();

  state.preview = 'multi';
  requests.length = 0;
  await openButton.click();
  const projectSelect = modal.getByRole('combobox', { name: '选择将离开的项目', exact: true });
  await projectSelect.waitFor();
  const selectedPreview = modal.getByRole('button', { name: '预览所选项目', exact: true });
  check(await projectSelect.inputValue() === '', 'multiple projects have no implicit selection');
  check(await selectedPreview.isDisabled(), 'multiple projects require explicit selection');
  check(requests.every((item) => item.body.project_id === undefined), 'initial multi-project previews do not assume the default project');
  await projectSelect.selectOption('project-t09-b');
  await selectedPreview.click();
  await modal.getByText('该项目没有本团队受影响任务、历史关联或会话。', { exact: true }).waitFor();
  check(requests.at(-1).body.project_id === 'project-t09-b', 'selected project is the preview target');
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click();
  await modal.waitFor({ state: 'detached' });

  state.preview = 'unknown';
  requests.length = 0;
  await page.locator('._memory-team-switcher-trigger').click();
  await page.getByText('T09 isolated team B', { exact: true }).last().click();
  await page.getByText('Teambition · project-t09-b', { exact: true }).waitFor();
  await openButton.click();
  await modal.getByText('team-t09-b', { exact: true }).waitFor();
  await modal.getByText('project-t09-b', { exact: true }).first().waitFor();
  check(await modal.getByText('project-t09-b', { exact: true }).first().isVisible(), 'team switch uses the new team project');
  check(requests.filter((item) => item.path.endsWith('/preview')).every((item) => item.body.team_id === 'team-t09-b'), 'team switch cannot leak the previous team id');
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click();

  state.disconnect = 'unknown';
  requests.length = 0;
  await page.getByRole('button', { name: '解除团队关联', exact: true }).click();
  await modal.getByRole('heading', { name: '解除 Teambition 关联', exact: true }).waitFor();
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).fill('保留未知原请求，仅记录后解除');
  await modal.getByRole('checkbox').check();
  await modal.getByRole('button', { name: '确认未知写入，不变更来源', exact: true }).click();
  await modal.getByText('Memhub 原生任务', { exact: true }).last().waitFor();
  check(await modal.getByText('Teambition · project-t09-b', { exact: true }).isVisible(), 'disconnect final confirmation names the original source');
  const disconnectButton = modal.getByRole('button', { name: '确认解除并恢复原生', exact: true });
  check(await disconnectButton.isDisabled(), 'disconnect requires a separate final acknowledgement');
  await modal.getByRole('checkbox', { name: /这不是个人断开/ }).check();
  const disconnectRequest = page.waitForRequest((request) => request.url().endsWith('/teambition/admin/change/disconnect'));
  await disconnectButton.click();
  await disconnectRequest;
  await modal.locator('.tea-alert--error').last().waitFor();
  const unknownError = await modal.locator('.tea-alert--error').last().textContent();
  check(/提交结果未知，请求编号 .* 已保留，禁止重发/.test(unknownError), 'unknown submit error is explicit');
  check(requests.filter((item) => item.path.endsWith('/disconnect')).length === 1, 'unknown disconnect outcome sends one submit');
  check(await modal.getByRole('button', { name: '确认解除并恢复原生', exact: true }).count() === 0, 'unknown disconnect outcome removes the resubmit action');
  check(await modal.getByText(/请求编号 .* 已保留/).isVisible(), 'unknown disconnect outcome retains its request id for reconciliation');
  await modal.getByRole('button', { name: '关闭', exact: true }).last().click();

  await page.locator('._memory-team-switcher-trigger').click();
  await page.getByText('T09 isolated team A', { exact: true }).last().click();
  await page.getByText('Teambition · project-t09-a', { exact: true }).waitFor();
  check(await page.getByText(/个人断开只撤销本人授权/).isVisible(), 'team disconnect is distinguished from personal disconnect');
  state.disconnect = 'success';
  requests.length = 0;
  await page.getByRole('button', { name: '解除团队关联', exact: true }).click();
  await modal.getByRole('textbox', { name: '仍继续变更的原因（必填）', exact: true }).fill('完成影响核对后解除团队关联');
  await modal.getByRole('checkbox').check();
  await modal.getByRole('button', { name: '确认未知写入，不变更来源', exact: true }).click();
  await modal.getByRole('checkbox', { name: /这不是个人断开/ }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await modal.locator('.tb-change-impact-final-action').scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'output/playwright/tb64/t11-disconnect-desktop.png', animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await modal.locator('.tb-change-impact-final-action').scrollIntoViewIfNeeded();
  const mobileContent = await modal.locator('.tb-change-impact-content').evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  check(mobileContent.client === mobileContent.scroll, '390px disconnect content wraps long identifiers without overflow');
  check(await modal.getByRole('button', { name: '确认解除并恢复原生', exact: true }).isVisible(), '390px disconnect submit remains visible');
  await page.screenshot({ path: 'output/playwright/tb64/t11-disconnect-mobile-390.png', animations: 'disabled' });
  await modal.getByRole('checkbox', { name: /这不是个人断开/ }).check();
  await modal.getByRole('button', { name: '确认解除并恢复原生', exact: true }).click();
  await page.getByText(/已解除 project-t09-a，恢复 Memhub 原生任务/).waitFor();
  const disconnectRequests = requests.filter((item) => item.path.endsWith('/disconnect'));
  check(disconnectRequests.length === 1, 'successful disconnect sends one submit');
  check(disconnectRequests[0].body.project_id === 'project-t09-a', 'disconnect preserves the project being left');
  check(disconnectRequests[0].body.confirmation_id === confirmationId, 'disconnect uses the current T09 confirmation');
  check(disconnectRequests[0].body.expected_revision === 3, 'disconnect uses the current configuration revision');
  check(disconnectRequests[0].body.reason === '完成影响核对后解除团队关联', 'disconnect preserves the unknown-write reason');
  check(Boolean(disconnectRequests[0].requestId), 'disconnect submits a stable request id');
  check(await page.getByText('Memhub 原生任务', { exact: true }).first().isVisible(), 'page refreshes to the native task source immediately');
  check(await page.getByRole('button', { name: '解除团队关联', exact: true }).count() === 0, 'disconnect action disappears after native routing resumes');

  return {
    checks,
    screenshots: [
      'output/playwright/tb64/t09-change-impact-desktop.png',
      'output/playwright/tb64/t09-change-impact-mobile-390.png',
      'output/playwright/tb64/t11-disconnect-desktop.png',
      'output/playwright/tb64/t11-disconnect-mobile-390.png',
    ],
    fixture: 'real React task-source page with isolated T09 public API contracts',
  };
}

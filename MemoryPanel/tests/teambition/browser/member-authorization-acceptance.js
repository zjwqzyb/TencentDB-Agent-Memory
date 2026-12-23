async (page) => {
  const base = 'http://127.0.0.1:5173';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const users = {
    a: {
      user_id: 'usr-a',
      auth_provider: 'local',
      external_id: 'usr-a',
      username: 'local-user-a',
      display_name: 'Local User A',
      status: 'active',
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z',
      user_type: 'user',
    },
    b: {
      user_id: 'usr-b',
      auth_provider: 'local',
      external_id: 'usr-b',
      username: 'local-user-b',
      display_name: 'Local User B',
      status: 'active',
      created_at: '2026-12-18T00:00:00.000Z',
      updated_at: '2026-12-18T00:00:00.000Z',
      user_type: 'user',
    },
  };
  const installIdentityRoutes = async (context) => {
    await context.route('**/api/v1/meta/auth/verify', async (route) => {
      const body = route.request().postDataJSON();
      const member = body.user_key === 'key-b' ? 'b' : 'a';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          request_id: 'tb64-member-web-qa',
          data: { valid: true, user: users[member] },
        }),
      });
    });
    await context.route('https://account.teambition.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<html><body>Isolated member OAuth</body></html>',
      });
    });
  };
  const login = async (target, member) => {
    await target.goto(`${base}/api/v1/meta/instances`);
    await target.evaluate(({ sessionUser, memberKey }) => {
      localStorage.setItem('tdai-panel.session', JSON.stringify({
        instanceId: 'instance-a',
        instanceName: 'Isolated QA',
        userKey: memberKey,
        user: sessionUser,
      }));
      localStorage.setItem('tdai-memory.activeTeam.v1', 'team-a');
      localStorage.setItem(`tdai-panel.onboarded.${sessionUser.user_id}`, '1');
    }, { sessionUser: users[member], memberKey: `key-${member}` });
    await target.goto(`${base}/#/`);
    await target.getByRole('heading', { name: 'Teambition', exact: true }).waitFor();
  };
  const selectAgent = async (target, member) => {
    await target.getByLabel('选择本人活动 Agent', { exact: true }).click();
    await target.getByText(`Agent ${member.toUpperCase()} (agent-${member})`, { exact: true })
      .first().click();
  };
  const collapseNavigation = async (target) => {
    const collapse = target.locator('.tea-menu__fold');
    if (await collapse.count()) await collapse.click();
    await target.waitForFunction(() => {
      const sidebar = document.querySelector('.tea-layout__sidebar');
      return sidebar && sidebar.getBoundingClientRect().width < 100;
    });
  };

  await installIdentityRoutes(page.context());
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, 'a');
  await page.getByText('团队接入状态', { exact: true }).waitFor();
  check(await page.getByText('已接入 Teambition', { exact: true }).isVisible(), 'team association is distinct from personal authorization');
  check(await page.getByText('本人授权状态', { exact: true }).isVisible(), 'personal authorization has its own label');
  check(await page.getByText('已授权', { exact: true }).isVisible(), 'member A is personally authorized');
  check(await page.getByText('project-a', { exact: true }).first().isVisible(), 'effective team project remains visible');
  await selectAgent(page, 'a');
  await page.getByText('Teambition accepted delivery', { exact: true }).waitFor();
  await page.screenshot({
    path: 'output/playwright/tb64/member-a-connected-desktop.png',
    fullPage: true,
    animations: 'disabled',
  });

  await page.getByText('Agent is verifying webhook retries', { exact: true }).click();
  await page.getByRole('button', { name: '释放我的领取', exact: true }).click();
  let writeFailure = null;
  await page.context().route('**/api/v1/teambition/issue', async (route) => {
    const body = route.request().postDataJSON();
    if (body.operation !== 'release' || !writeFailure) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: writeFailure === 'TB_WRITE_INDETERMINATE' ? 409 : 403,
      contentType: 'application/json',
      body: JSON.stringify({
        code: writeFailure === 'TB_WRITE_INDETERMINATE' ? 409 : 403,
        message: writeFailure,
        request_id: 'tb64-member-write-web-qa',
        data: {},
      }),
    });
  });
  const writeFailures = [
    ['TB_WRITE_DISABLED', '部署方已停用任务写入，本次操作未同步到 TB。'],
    ['TB_WRITE_REAUTH_REQUIRED', '本人授权不包含任务写入权限，本次操作未同步到 TB。请重新授权。'],
    ['TB_WRITE_INDETERMINATE', 'TB 写入结果不明，本次操作不能记为已同步。请先按原请求编号对账，不要换号重发。'],
  ];
  for (const [code, expected] of writeFailures) {
    writeFailure = code;
    await page.getByRole('button', { name: '确认释放领取', exact: true }).click();
    await page.getByText(expected, { exact: true }).waitFor();
    check(await page.getByText('领取已释放，TB 任务完成状态未改变。', { exact: true }).count() === 0, `${code} is not presented as synchronized`);
    checks.push(`${code} explains the unsynchronized outcome`);
  }
  await page.screenshot({
    path: 'output/playwright/tb64/member-write-indeterminate-desktop.png',
    animations: 'disabled',
  });
  writeFailure = null;
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.reload();
  await page.getByLabel('选择本人活动 Agent', { exact: true }).waitFor();
  await selectAgent(page, 'a');
  await page.getByText('Teambition accepted delivery', { exact: true }).waitFor();

  const contextB = await page.context().browser().newContext({ viewport: { width: 1440, height: 1000 } });
  await installIdentityRoutes(contextB);
  const memberB = await contextB.newPage();
  await login(memberB, 'b');
  await memberB.getByText('本人授权状态', { exact: true }).waitFor();
  check(await memberB.getByText('未授权', { exact: true }).isVisible(), 'member B does not inherit member A authorization');
  check(await memberB.getByText('已接入 Teambition', { exact: true }).isVisible(), 'member B still sees the configured team source');
  check(await memberB.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'unauthorized member does not regain native task creation');
  await memberB.getByRole('button', { name: '连接', exact: true }).click();
  await memberB.waitForURL((url) => url.origin === 'https://account.teambition.com');
  const state = new URL(memberB.url()).searchParams.get('state');
  check(Boolean(state), 'member B authorization has its own OAuth state');
  await memberB.goto(`${base}/api/v1/teambition/callback?code=b&state=${encodeURIComponent(state)}`);
  await memberB.getByText('Teambition 已连接。', { exact: true }).waitFor();
  await selectAgent(memberB, 'b');
  await memberB.getByText('Task for tb-b', { exact: true }).waitFor();
  check(await memberB.getByText('Teambition accepted delivery', { exact: true }).count() === 0, 'member B reads only tasks visible to the intersection of team and personal scope');

  let disconnectRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/api/v1/teambition/disconnect')) {
      disconnectRequests += 1;
    }
  });
  await page.getByRole('button', { name: '断开本人授权', exact: true }).click();
  await page.getByRole('heading', { name: '断开本人授权', exact: true }).waitFor();
  await page.getByText('仅断开你在当前团队的 Teambition 授权，团队项目和其他成员授权保持不变。', { exact: true }).waitFor();
  check(disconnectRequests === 0, 'opening the impact confirmation does not disconnect');
  await page.screenshot({
    path: 'output/playwright/tb64/member-disconnect-confirm-desktop.png',
    animations: 'disabled',
  });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await collapseNavigation(page);
  await page.getByRole('button', { name: '断开本人授权', exact: true }).click();
  await page.getByRole('heading', { name: '断开本人授权', exact: true }).waitFor();
  check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'disconnect confirmation fits a 390px viewport');
  const mobileDialog = await page.locator('.tb-disconnect-modal').evaluate((root) => {
    const inner = root.querySelector('.tea-dialog__inner');
    const body = root.querySelector('.tea-dialog__body');
    const rootRect = root.getBoundingClientRect();
    const innerRect = inner.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    return {
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
      innerRight: innerRect.right,
      rootRight: rootRect.right,
      leftPadding: bodyRect.left - innerRect.left,
      rightPadding: innerRect.right - bodyRect.right,
    };
  });
  check(mobileDialog.scrollWidth <= mobileDialog.clientWidth, `disconnect dialog content does not overflow: ${JSON.stringify(mobileDialog)}`);
  check(mobileDialog.innerRight <= mobileDialog.rootRight + 1, 'disconnect inner container stays inside the modal');
  check(Math.abs(mobileDialog.leftPadding - mobileDialog.rightPadding) < 1, 'disconnect content has symmetric horizontal padding');
  const mobileConfirm = await page.getByRole('button', { name: '确认断开本人授权', exact: true }).boundingBox();
  check(mobileConfirm && mobileConfirm.x >= 16 && mobileConfirm.x + mobileConfirm.width <= 374, 'disconnect confirmation button remains fully visible');
  await page.screenshot({
    path: 'output/playwright/tb64/member-disconnect-confirm-mobile.png',
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '确认断开本人授权', exact: true }).click();
  await page.getByText('未授权', { exact: true }).waitFor();
  check(disconnectRequests === 1, 'confirmation sends one personal disconnect request');
  check(await page.getByText('已接入 Teambition', { exact: true }).isVisible(), 'personal disconnect preserves team association');
  check(await page.getByText('project-a', { exact: true }).first().isVisible(), 'personal disconnect preserves the effective project');
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'personal disconnect does not reopen native task creation');
  await page.screenshot({
    path: 'output/playwright/tb64/member-a-disconnected-desktop.png',
    fullPage: true,
    animations: 'disabled',
  });
  const longProjectId = 'project-6b29e46cd7dbd71808c01c0f6b29e46cd7dbd71808c01c0f';
  await page.context().route('**/api/v1/teambition/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        message: 'ok',
        data: { configured: true, connected: false, default_project_id: longProjectId },
      }),
    });
  });
  await page.getByRole('button', { name: '刷新 Teambition 连接状态', exact: true }).click();
  await page.getByText(longProjectId, { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  check(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'disconnected state fits a 390px viewport');
  await page.screenshot({
    path: 'output/playwright/tb64/member-a-disconnected-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });

  await memberB.getByRole('button', { name: '刷新 Teambition 连接状态', exact: true }).click();
  await memberB.getByText('已授权', { exact: true }).waitFor();
  await selectAgent(memberB, 'b');
  await memberB.getByText('Task for tb-b', { exact: true }).waitFor();
  check(await memberB.getByText('已接入 Teambition', { exact: true }).isVisible(), 'member B remains authorized after member A disconnects');
  await contextB.close();

  return {
    checks,
    fixture: 'real React UI and local Panel harness with two isolated browser contexts and simulated OAuth/TB upstreams',
    screenshots: [
      'output/playwright/tb64/member-a-connected-desktop.png',
      'output/playwright/tb64/member-write-indeterminate-desktop.png',
      'output/playwright/tb64/member-disconnect-confirm-desktop.png',
      'output/playwright/tb64/member-disconnect-confirm-mobile.png',
      'output/playwright/tb64/member-a-disconnected-desktop.png',
      'output/playwright/tb64/member-a-disconnected-mobile.png',
    ],
  };
}

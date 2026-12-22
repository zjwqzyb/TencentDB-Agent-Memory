async (page) => {
  const context = page.context();
  const base = 'http://127.0.0.1:5174';
  const checks = [];
  const check = (condition, name) => {
    if (!condition) throw new Error(name);
    checks.push(name);
  };
  const issueTargets = [];
  page.on('request', (request) => {
    if (!new URL(request.url()).pathname.endsWith('/api/v1/teambition/issue')) return;
    const body = request.postDataJSON();
    if (body.operation === 'list') issueTargets.push(body.teambition?.project_id);
  });
  const user = {
    user_id: 'usr-a',
    auth_provider: 'local',
    external_id: 'usr-a',
    username: 'local-user-a',
    display_name: 'Local User A',
    status: 'active',
    created_at: '2026-12-18T00:00:00.000Z',
    updated_at: '2026-12-18T00:00:00.000Z',
    user_type: 'user',
  };
  const refresh = () => page.getByRole('button', {
    name: '刷新 Teambition 连接状态',
    exact: true,
  }).click();
  const selectAgent = async () => {
    const select = page.getByLabel('选择本人活动 Agent', { exact: true });
    await select.click();
    await page.getByText('Agent A (agent-a)', { exact: true }).first().click();
  };
  const changeDefault = async (projectId) => {
    const result = await page.evaluate(async (value) => {
      const response = await fetch('/__qa/default-project', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: value }),
      });
      return { ok: response.ok, body: await response.text() };
    }, projectId);
    check(result.ok, `Panel fixture accepted ${String(projectId)}: ${result.body}`);
  };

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
  await page.goto(`${base}/#/`);
  await page.getByLabel('选择 Teambition 项目', { exact: true }).waitFor();
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'default project hides native creation');
  await selectAgent();
  await page.getByText('Teambition accepted delivery', { exact: true }).waitFor();
  check(issueTargets.at(-1) === 'project-a', 'initial task query targets Panel project A');
  await page.screenshot({
    path: 'output/playwright/tb64/workbench-project-a.png',
    fullPage: true,
    animations: 'disabled',
  });

  await changeDefault('project-b');
  await refresh();
  await page.getByLabel('选择本人活动 Agent', { exact: true }).waitFor();
  await selectAgent();
  await page.waitForFunction(() => {
    const element = document.querySelector('._memory-workbench-teambition-browser');
    return element?.textContent?.includes('本页没有 TB 任务');
  });
  check(issueTargets.at(-1) === 'project-b', 'next task query targets Panel project B without restarting Web');
  check(await page.getByText('Teambition accepted delivery', { exact: true }).count() === 0, 'project A task state does not survive the switch');
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'project B still hides native creation');
  await page.screenshot({
    path: 'output/playwright/tb64/workbench-project-b.png',
    fullPage: true,
    animations: 'disabled',
  });

  await changeDefault(null);
  await refresh();
  await page.getByRole('button', { name: '新建任务', exact: true }).waitFor();
  check(await page.getByLabel('选择 Teambition 项目', { exact: true }).isVisible(), 'legacy team keeps explicit Teambition selection');
  check(await page.getByText('当前旧部署仍使用原生任务。你也可以连接 Teambition，并显式选择有权访问的项目。', { exact: true }).isVisible(), 'legacy team explains native compatibility');

  await context.route('**/api/v1/teambition/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        message: 'ok',
        data: { configured: true, connected: true, default_project_id: '   ' },
      }),
    });
  });
  await refresh();
  await page.getByText(/Invalid Teambition response field: default_project_id/).waitFor();
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'blank project does not fall back to native creation');
  check(await page.getByLabel('选择 Teambition 项目', { exact: true }).count() === 0, 'blank project does not open Teambition tasks');
  await context.unroute('**/api/v1/teambition/status');

  await context.route('**/api/v1/teambition/status', async (route) => {
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":503,"message":"unavailable","data":null}' });
  });
  await refresh();
  await page.getByText(/原生任务写入暂未开放/).waitFor();
  check(await page.getByRole('button', { name: '新建任务', exact: true }).count() === 0, 'Panel failure does not fall back to native creation');
  await context.unroute('**/api/v1/teambition/status');

  await page.evaluate(async () => {
    await fetch('/__qa/disable', { method: 'POST' });
  });
  await refresh();
  await page.getByRole('button', { name: '新建任务', exact: true }).waitFor();
  check(await page.getByLabel('选择 Teambition 项目', { exact: true }).count() === 0, 'explicitly disabled team hides Teambition selection');
  await page.screenshot({
    path: 'output/playwright/tb64/workbench-native-unconfigured.png',
    fullPage: true,
    animations: 'disabled',
  });

  return {
    checks,
    fixture: 'real React UI and local Panel harness; Web stayed running during A to B switch',
    issueTargets,
    screenshots: [
      'output/playwright/tb64/workbench-project-a.png',
      'output/playwright/tb64/workbench-project-b.png',
      'output/playwright/tb64/workbench-native-unconfigured.png',
    ],
  };
}

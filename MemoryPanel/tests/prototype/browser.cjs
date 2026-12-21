// Run against fixture.ts serving both production builds. Supply Playwright via NODE_PATH.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require("playwright");
const fixture = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const legacy = JSON.parse(
  fs.readFileSync(path.join(__dirname, "legacy-claim-keys.json"), "utf8"),
);
const [listKey, formKey] = Object.keys(legacy);
const scope = { team_id: fixture.team, asset_id: fixture.asset };
const contexts = [];
let profileNumber = 0;
async function capture(page, filename) {
  if (!process.env.PROTOTYPE_QA_EVIDENCE_DIR) return;
  const dir = process.env.PROTOTYPE_QA_EVIDENCE_DIR;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, filename + ".png"),
    animations: "disabled",
  });
}
const profiles = fs.mkdtempSync(path.join(os.tmpdir(), "prototype-profiles-"));

async function post(action, args, who = "owner") {
  const res = await fetch(fixture.baseUrl + "/api/v1/meta/" + action, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Tdai-Service-Id": fixture.instanceId,
      "X-Tdai-User-Key": fixture[who].userKey,
    },
    body: JSON.stringify(args),
  });
  const json = await res.json();
  assert.equal(json.code, 0, action + " " + json.message);
  return json.data;
}

async function profile(who, seed, target = scope) {
  const context = await chromium.launchPersistentContext(
    path.join(profiles, who + "-" + profileNumber++),
    {
      headless: true,
      channel: process.env.PLAYWRIGHT_CHANNEL || "chrome",
      args: ["--disable-sync"],
      locale: "zh-CN",
      viewport: { width: 1600, height: 1000 },
    },
  );
  contexts.push(context);
  context.on("response", (response) => {
    const endpoint = new URL(response.url()).pathname;
    if (/\/prototype\/(project\/create|page\/(save|restore))$/.test(endpoint))
      console.log(response.status(), endpoint);
  });
  const page = context.pages()[0];
  page.on("pageerror", (error) =>
    console.error("Browser error:", error.message),
  );
  page.setDefaultTimeout(12000);
  const { valid, user } = await post(
    "auth/verify",
    { user_key: fixture[who].userKey },
    who,
  );
  assert.ok(valid && user.user_id === fixture[who].user_id);
  // Navigate once to the fixture origin before setting the normal persisted login.
  await page.goto(fixture.baseUrl + "/api/v1/meta/instances");
  await page.evaluate(
    ({ session, team, seed }) => {
      localStorage.setItem("tdai-panel.session", JSON.stringify(session));
      localStorage.setItem("tdai-memory.activeTeam.v1", team);
      localStorage.setItem("tdai-panel.onboarded." + session.user.user_id, "1");
      for (const [key, value] of Object.entries(seed ?? {}))
        localStorage.setItem(key, value);
    },
    {
      session: {
        instanceId: fixture.instanceId,
        instanceName: "QA",
        user,
        userKey: fixture[who].userKey,
      },
      team: target.team_id,
      seed,
    },
  );
  return page;
}

function link(view = "list", target = scope, version) {
  const query = new URLSearchParams({
    ...target,
    view,
    page_key: view === "list" ? "claim-list" : "claim-form",
  });
  if (version !== undefined) query.set("version", String(version));
  return fixture.baseUrl + "/prototype-editor/?" + query + "#/claims";
}

const dialog = (page) => page.getByTestId("migration-dialog");
const confirmImport = (page) =>
  page.getByRole("button", { name: "确认导入为个人草稿" });
async function openMigration(page) {
  await page.getByTestId("team-prototype-status").waitFor();
  if (!(await dialog(page).isVisible()))
    await page.getByTestId("open-migration").click();
  await dialog(page).waitFor();
}
async function checkBytes(page, expected) {
  const raw = await page.evaluate(
    (keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])),
    [listKey, formKey],
  );
  assert.deepEqual(raw, expected);
}
async function drafts(page) {
  return page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("prototype:team-draft:"))
      .map((k) => JSON.parse(localStorage.getItem(k))),
  );
}
const pages = async (target) =>
  (await post("prototype/page/list", target)).items;
async function closeDialog(page) {
  await page
    .locator(".ant-modal:visible")
    .getByRole("button", { name: /^取\s*消$/ })
    .click();
  await dialog(page).waitFor({ state: "hidden" });
}
async function migration() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "浏览器迁移验证",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  const page = await profile("owner", legacy, target);
  await page.goto(link("list", target));
  await openMigration(page);
  assert.match(await dialog(page).innerText(), /历史索赔编号/);
  await closeDialog(page);
  await checkBytes(page, legacy);
  assert.equal((await drafts(page)).length, 0);
  assert.equal((await pages(target)).length, 0);
  for (const [raw, expected] of [
    ["{", /JSON/],
    [
      JSON.stringify({ ...JSON.parse(legacy[listKey]), extraFlag: true }),
      /extraFlag/,
    ],
  ]) {
    await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), {
      key: listKey,
      raw,
    });
    await page.reload();
    await openMigration(page);
    assert.match(await dialog(page).innerText(), expected);
    assert.ok(await confirmImport(page).isDisabled());
    await checkBytes(page, { ...legacy, [listKey]: raw });
    assert.equal((await drafts(page)).length, 0);
    await closeDialog(page);
  }
  await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), {
    key: listKey,
    raw: legacy[listKey],
  });
  await page.reload();
  await openMigration(page);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "导出原始旧键备份" }).click(),
  ]);
  const bundle = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
  assert.deepEqual(bundle.keys, legacy);
  await confirmImport(page).click();
  await dialog(page).waitFor({ state: "hidden" });
  assert.equal((await drafts(page)).length, 1);
  assert.equal((await pages(target)).length, 0);
  await checkBytes(page, legacy);
  await openMigration(page);
  await confirmImport(page).click();
  assert.match(
    await page.locator("body").innerText(),
    /已导入|重复|已有个人草稿/,
  );
  await checkBytes(page, legacy);
  assert.equal((await pages(target)).length, 0);
  console.log(
    "PASS migration raw bytes, backup, cancel, malformed and unknown fields, explicit draft, duplicate, no shared history",
  );
}
async function migrationEdges() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "已有版本的迁移目标",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  const empty = { format_version: 1, views: ["list"], components: [] };
  await post("prototype/page/save", {
    ...target,
    request_id: "blank-list",
    pages: [{ page_key: "claim-list", base_version: null, snapshot: empty }],
  });
  const page = await profile("owner", undefined, target);
  await page.goto(link("list", target));
  await openMigration(page);
  assert.ok(await confirmImport(page).isDisabled());
  const source = "https://legacy.example.invalid";
  const file = Buffer.from(
    JSON.stringify({ format_version: 1, source_origin: source, keys: legacy }),
  );
  await page.getByTestId("migration-file").setInputFiles({
    name: "legacy.json",
    mimeType: "application/json",
    buffer: file,
  });
  await dialog(page)
    .getByText(/目标已有共享版本/)
    .waitFor();
  assert.match(await dialog(page).innerText(), /legacy[.]example[.]invalid/);
  await confirmImport(page).click();
  await dialog(page).waitFor({ state: "hidden" });
  const [draft] = await drafts(page);
  assert.deepEqual(draft.base_versions, {
    "claim-list": 1,
    "claim-form": null,
  });
  assert.deepEqual(draft.migration, {
    sourceOrigin: source,
    list: legacy[listKey],
    form: legacy[formKey],
  });
  assert.deepEqual(
    (await pages(target)).map((p) => [p.page_key, p.version]),
    [["claim-list", 1]],
  );
  await page.reload();
  await page.getByRole("button", { name: /继续个人草稿/ }).waitFor();
  assert.equal((await drafts(page))[0].updated_at, draft.updated_at);
  const denied = await profile("other", legacy, { team_id: fixture.second });
  await denied.goto(link("list", target));
  await denied.getByTestId("claim-config-error").waitFor();
  assert.equal(await denied.getByTestId("team-prototype-status").count(), 0);
  assert.equal(await denied.getByTestId("migration-dialog").count(), 0);
  assert.equal((await drafts(denied)).length, 0);
  await checkBytes(denied, legacy);
  const reader = await profile("reader", legacy, target);
  await reader.goto(link("list", target));
  await reader.getByText("当前成员只有读取权限", { exact: true }).waitFor();
  assert.equal(
    await reader.getByRole("button", { name: "编辑原型", exact: true }).count(),
    0,
  );
  assert.equal(await reader.getByTestId("migration-dialog").count(), 0);
  assert.equal((await drafts(reader)).length, 0);
  await checkBytes(reader, legacy);
  console.log(
    "PASS cross-origin import onto V1, absent old keys, preserved draft on reload, denied and read-only browser access",
  );
}
const toolbar = (page) => page.getByTestId("prototype-editor");
async function selectView(page, name) {
  await toolbar(page).locator(".vben-prototype-editor__page").click();
  await page
    .locator(".ant-select-dropdown:visible")
    .getByText(name, { exact: true })
    .click();
}
async function editInput(page, id, value) {
  const input = page.locator("#" + id);
  await input.fill(value);
  await input.blur();
}
async function editColumn(page, value) {
  const header = page
    .getByTestId("claim-list")
    .locator('.ant-table-thead th [data-testid^="claim-list-column-"]')
    .first();
  await header.click();
  await editInput(page, "claim-list-column-title", value);
}
async function sharedSave(page) {
  const response = page.waitForResponse((r) =>
    r.url().endsWith("/prototype/page/save"),
  );
  await toolbar(page)
    .getByRole("button", { name: "共享保存", exact: true })
    .click();
  return (await response).json();
}
async function resume(page) {
  await page.getByRole("button", { name: /继续个人草稿/ }).click();
  await toolbar(page).waitFor();
}
async function crossBrowser() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "跨浏览器索赔验证",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  await post("acl/grant", {
    asset_id: target.asset_id,
    subject_type: "user",
    subject_id: fixture.editor.user_id,
    permission: "write",
    granted_by: fixture.owner.user_id,
  });
  const a = await profile("owner", legacy, target);
  const b = await profile("editor", undefined, target);
  await Promise.all([
    a.goto(link("list", target)),
    b.goto(link("list", target)),
  ]);
  await openMigration(a);
  await confirmImport(a).click();
  await dialog(a).waitFor({ state: "hidden" });
  await a.getByTestId("claim-list-search-keyword").click();
  await editInput(a, "claim-list-search-label", "联验查询条件");
  await editColumn(a, "联验索赔编号");
  await a.getByTestId("claim-list-move-down").click();
  await selectView(a, "编辑");
  await a
    .getByTestId("claim-live-form")
    .getByRole("button", { name: /^修改字段：/ })
    .first()
    .click();
  await editInput(a, "claim-field-label", "联验编辑字段");
  await a.getByTestId("library-item-Group").click();
  await editInput(a, "claim-group-label", "联验分组");
  await selectView(a, "详情");
  await a.getByTestId("library-item-DetailTable").click();
  await editInput(a, "claim-table-label", "联验明细表");
  await editInput(a, "claim-table-columns", "数量|qty");
  const receipt = await sharedSave(a);
  assert.equal(receipt.code, 0, receipt.message);
  assert.deepEqual(receipt.data.versions, { "claim-list": 1, "claim-form": 1 });
  await b.goto(fixture.baseUrl + "/#/prototypes");
  await b
    .getByTestId("prototype-project-list")
    .getByText(target.asset_id, { exact: true })
    .click();
  for (const [view, label] of [
    ["list", "列表"],
    ["create", "新增"],
    ["edit", "编辑"],
    ["view", "详情"],
  ]) {
    await b
      .getByTestId(
        "prototype-page-" + (view === "list" ? "claim-list" : "claim-form"),
      )
      .click();
    await b
      .locator("._prototype-view-controls")
      .getByText(label, { exact: true })
      .first()
      .click();
    const popup = b.context().waitForEvent("page");
    await b.getByTestId("prototype-open-editor").click();
    const opened = await popup;
    assert.equal(
      new URL(opened.url()).searchParams.get("asset_id"),
      target.asset_id,
    );
    await opened
      .getByTestId("team-prototype-status")
      .getByText(/列表 V1，表单 V1/)
      .waitFor();
    if (view === "list") {
      await opened.getByText("联验查询条件", { exact: true }).first().waitFor();
      const headers = await opened
        .getByTestId("claim-list")
        .locator(".ant-table-thead th")
        .allTextContents();
      assert.ok(headers.findIndex((text) => text.includes("联验索赔编号")) > 0);
    } else {
      await opened.getByTestId("claim-live-form").waitFor();
      if (view === "edit") {
        const form = opened.getByTestId("claim-live-form");
        for (const text of ["联验编辑字段", "联验分组"])
          await form.getByText(text, { exact: true }).first().waitFor();
      }
      if (view === "view") {
        for (const label of ["联验明细表", "数量"])
          await opened
            .getByTestId("claim-live-form")
            .getByText(label, { exact: true })
            .first()
            .waitFor();
      }
      if (view === "view")
        assert.equal(
          await opened
            .getByTestId("claim-live-form")
            .locator("input:enabled:not([readonly]):visible")
            .count(),
          0,
        );
    }
    await capture(opened, "claim-" + view + "-v1");
    await opened.close();
  }
  await a.reload();
  await a.getByRole("button", { name: "编辑原型", exact: true }).click();
  await editColumn(a, "设备 A 私人修改");
  await b.goto(link("list", target));
  await b.getByText("联验索赔编号", { exact: true }).first().waitFor();
  assert.equal(
    await b.getByText("设备 A 私人修改", { exact: true }).count(),
    0,
  );
  await b.getByRole("button", { name: "编辑原型", exact: true }).click();
  await editColumn(b, "设备 B 并发修改");
  const [one, two] = await Promise.all([sharedSave(a), sharedSave(b)]);
  assert.deepEqual([one.code, two.code].sort(), [0, 409]);
  const loser = one.code === 409 ? a : b;
  await loser.getByTestId("conflict-dialog").waitFor();
  assert.match(
    await loser.getByTestId("conflict-latest").innerText(),
    /设备 [AB]/,
  );
  await loser.reload();
  await resume(loser);
  assert.equal((await sharedSave(loser)).code, 409);
  await loser.getByTestId("accept-latest-base").click();
  const reapplied = await sharedSave(loser);
  assert.equal(reapplied.code, 0);
  assert.deepEqual(reapplied.data.versions, { "claim-list": 3 });
  const heads = await pages(target);
  assert.equal(heads.find((p) => p.page_key === "claim-form").version, 1);
  console.log(
    "PASS independent profiles, joint list/form save, four ERP views, private draft, conflict, reload, explicit rebase",
  );
}
async function initialRace() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "并发首次初始化",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  await post("acl/grant", {
    asset_id: target.asset_id,
    subject_type: "user",
    subject_id: fixture.editor.user_id,
    permission: "write",
    granted_by: fixture.owner.user_id,
  });
  const devices = await Promise.all(
    ["owner", "editor"].map(async (who) => {
      const page = await profile(who, legacy, target);
      await page.goto(link("list", target));
      await openMigration(page);
      await confirmImport(page).click();
      await dialog(page).waitFor({ state: "hidden" });
      await editColumn(page, who + " 初始版本");
      return page;
    }),
  );
  const receipts = await Promise.all(devices.map(sharedSave));
  assert.deepEqual(receipts.map((row) => row.code).sort(), [0, 409]);
  const loser = devices[receipts.findIndex((row) => row.code === 409)];
  await loser.getByTestId("conflict-dialog").waitFor();
  await checkBytes(loser, legacy);
  await loser.reload();
  await resume(loser);
  const [draft] = await drafts(loser);
  assert.deepEqual(draft.base_versions, {
    "claim-list": null,
    "claim-form": null,
  });
  assert.deepEqual(
    (await pages(target)).map((p) => p.version),
    [1, 1],
  );
  console.log(
    "PASS concurrent initial joint save: two fresh browsers, one shared commit, loser keeps original draft and old keys",
  );
}
async function delayedSave() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "保存中的新编辑",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  const page = await profile("owner", legacy, target);
  await page.goto(link("list", target));
  await openMigration(page);
  await confirmImport(page).click();
  await dialog(page).waitFor({ state: "hidden" });
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    "**/prototype/page/save",
    async (route) => {
      try {
        const response = await route.fetch();
        committed.resolve();
        await release.promise;
        await route.fulfill({ response });
      } catch (error) {
        committed.reject(error);
        throw error;
      }
    },
    { times: 1 },
  );
  const submitted = sharedSave(page);
  try {
    await committed.promise;
    await editColumn(page, "请求发出后新增的私人列名");
  } finally {
    release.resolve();
  }
  assert.equal((await submitted).code, 0);
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="team-prototype-status"]')
      ?.textContent.includes("个人草稿尚未共享"),
  );
  const [draft] = await drafts(page);
  assert.equal(draft.list.columns[0].title, "请求发出后新增的私人列名");
  assert.equal(draft.base_versions["claim-list"], 1);
  const shared = await post("prototype/page/get", {
    ...target,
    page_key: "claim-list",
    version: 1,
  });
  assert.ok(
    !JSON.stringify(shared.snapshot).includes("请求发出后新增的私人列名"),
  );
  await page.reload();
  await resume(page);
  const v2 = await sharedSave(page);
  assert.deepEqual(v2.data.versions, { "claim-list": 2 });
  console.log(
    "PASS new edit survives delayed acknowledgement and reload, then saves separately against V1",
  );
}
async function panel() {
  const name = "Panel 联验 " + Date.now();
  const page = await profile("owner");
  const route = fixture.baseUrl + "/#/prototypes";
  await page.goto(route);
  await page.getByTestId("prototype-create-project").click();
  await page.getByTestId("prototype-project-name").fill(name);
  const created = page.waitForResponse((r) =>
    r.url().endsWith("/prototype/project/create"),
  );
  await page.getByTestId("prototype-create-submit").click();
  const asset = (await (await created).json()).data;
  const target = { ...scope, asset_id: asset.asset_id };
  const section = page.getByTestId("prototype-project-detail");
  await section.getByText(asset.asset_id, { exact: true }).waitFor();
  await page.getByTestId("prototype-page-claim-list").click();
  async function openFromPanel(panelPage, view, version) {
    const opened = panelPage.context().waitForEvent("page");
    await panelPage.getByTestId("prototype-open-editor").click();
    const erp = await opened;
    await erp.waitForLoadState("domcontentloaded");
    const url = new URL(erp.url());
    const expected = new URL(link(view, target, version));
    assert.equal(
      url.origin + url.pathname,
      expected.origin + expected.pathname,
    );
    assert.deepEqual(
      Object.fromEntries(url.searchParams),
      Object.fromEntries(expected.searchParams),
    );
    await erp.getByTestId("team-prototype-status").waitFor();
    return erp;
  }
  const initial = await openFromPanel(page, "list");
  await initial.getByRole("button", { name: "编辑原型", exact: true }).click();
  const receipt = await sharedSave(initial);
  assert.deepEqual(receipt.data.versions, { "claim-list": 1 });
  await initial.getByRole("button", { name: "编辑原型", exact: true }).click();
  await initial.getByTestId("claim-list-library-searchInput").click();
  await initial.getByTestId("claim-list-library-column").click();
  await editInput(initial, "claim-list-column-title", "从空页加入的列");
  const populated = await sharedSave(initial);
  assert.deepEqual(populated.data.versions, { "claim-list": 2 });
  await initial.close();
  const first = await post("prototype/page/get", {
    ...target,
    page_key: "claim-list",
    version: 1,
  });
  await page.reload();
  await page.getByText(name, { exact: true }).first().click();
  await page.getByTestId("prototype-page-claim-list").click();
  await page.getByTestId("prototype-history-v1").click();
  const pinned = await openFromPanel(page, "list", 1);
  await pinned
    .getByText(/历史版本 V1，?只读/)
    .first()
    .waitFor();
  await pinned.close();
  await page.getByTestId("prototype-restore-v1").click();
  const response = page.waitForResponse((r) =>
    r.url().endsWith("/prototype/page/restore"),
  );
  await page.getByTestId("prototype-restore").click();
  const restore = (await (await response).json()).data;
  assert.equal(restore.version, 3);
  assert.equal(restore.base_version, 2);
  assert.equal(restore.restore_version, 1);
  assert.deepEqual(restore.snapshot, first.snapshot);
  await page.getByTestId("prototype-history-v3").waitFor();
  await capture(page, "panel-restored-v3");
  const reader = await profile("reader", undefined, target);
  await reader.goto(route);
  await reader.getByText(name, { exact: true }).first().click();
  await reader.getByTestId("prototype-page-claim-list").click();
  assert.ok(await reader.getByTestId("prototype-restore-v1").isDisabled());
  await reader.getByTestId("prototype-page-claim-form").click();
  for (const [view, label] of [
    ["create", "新增"],
    ["edit", "编辑"],
    ["view", "详情"],
  ]) {
    const viewChoice = reader
      .locator("._prototype-view-controls")
      .getByText(label, { exact: true })
      .first();
    await viewChoice.click();
    const erp = await openFromPanel(reader, view);
    await erp.getByTestId("claim-live-form").waitFor();
    await erp.close();
  }
  console.log(
    "PASS Panel create, four same-origin ERP links, read-only history, confirmed restore and reader restriction",
    target.team_id,
    asset.asset_id,
  );
}
async function fixedHistory() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "历史版本渲染兼容性",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  const empty = { format_version: 1, views: ["list"], components: [] };
  const key = "future.widget";
  await post("prototype/contract/publish", {
    ...target,
    component_type: key,
    contract_version: 1,
    definition: {
      properties: {},
      slots: {},
      bindings: [],
      interactions: [],
      views: ["list"],
    },
  });
  const unit = { page_key: "claim-list", base_version: null, snapshot: empty };
  await post("prototype/page/save", {
    ...target,
    request_id: "history-v1",
    pages: [unit],
  });
  const snapshot = {
    ...empty,
    components: [
      {
        id: "future",
        type: key,
        contract_version: 1,
        parent_id: null,
        slot: null,
        order: 0,
        props: {},
        bindings: {},
      },
    ],
  };
  await post("prototype/page/save", {
    ...target,
    request_id: "history-v2",
    pages: [{ ...unit, base_version: 1, snapshot }],
  });
  const page = await profile("owner", undefined, target);
  await page.goto(link("list", target, 1));
  await page
    .getByTestId("team-prototype-status")
    .getByText(/历史版本 V1/)
    .waitFor();
  await page.getByTestId("claim-list").waitFor();
  await page.goto(link("list", target));
  await page
    .getByTestId("claim-config-error")
    .getByText(/future.widget@1/)
    .waitFor();
  assert.equal(await page.getByTestId("prototype-editor").count(), 0);
  await page.goto(link("list", target, 40));
  await page.getByTestId("claim-config-error").waitFor();
  assert.equal(await page.getByTestId("team-prototype-status").count(), 0);
  assert.deepEqual(
    (await pages(target)).map((p) => p.version),
    [2],
  );
  console.log(
    "PASS pinned V1 renders after unsupported V2; current and missing versions fail visibly without changing history",
  );
}
async function retryLostReceipt() {
  const asset = await post("prototype/project/create", {
    team_id: scope.team_id,
    name: "丢失成功通知",
  });
  const target = { ...scope, asset_id: asset.asset_id };
  const page = await profile("owner", legacy, target);
  await page.goto(link("list", target));
  await openMigration(page);
  await confirmImport(page).click();
  await dialog(page).waitFor({ state: "hidden" });
  let original;
  await page.route(
    "**/prototype/page/save",
    async (route) => {
      original = route.request().postDataJSON();
      const committed = await route.fetch();
      assert.equal((await committed.json()).code, 0);
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  const failure = page.waitForEvent("requestfailed", (r) =>
    r.url().endsWith("/prototype/page/save"),
  );
  await toolbar(page)
    .getByRole("button", { name: "共享保存", exact: true })
    .click();
  await failure;
  await page.waitForFunction(
    () =>
      !document
        .querySelector('[data-testid="team-prototype-status"]')
        ?.textContent.includes("正在共享保存"),
  );
  assert.equal(
    (await drafts(page))[0].pending_request.request_id,
    original.request_id,
  );
  await editColumn(page, "丢失回复之后的新标题");
  await page.reload();
  await resume(page);
  const next = page.waitForRequest((r) =>
    r.url().endsWith("/prototype/page/save"),
  );
  const receipt = await sharedSave(page);
  assert.equal(receipt.code, 0);
  assert.deepEqual((await next).postDataJSON(), original);
  await page.waitForFunction(() =>
    document
      .querySelector('[data-testid="team-prototype-status"]')
      ?.textContent.includes("个人草稿尚未共享"),
  );
  const [draft] = await drafts(page);
  assert.equal(draft.list.columns[0].title, "丢失回复之后的新标题");
  assert.deepEqual(draft.base_versions, { "claim-list": 1, "claim-form": 1 });
  assert.deepEqual(
    (await pages(target)).map((p) => p.version),
    [1, 1],
  );
  const latest = await sharedSave(page);
  assert.deepEqual(latest.data.versions, { "claim-list": 2 });
  console.log(
    "PASS browser replays original request after a lost success, even after editing and restarting, then saves new changes separately",
  );
}
async function teamSwitch() {
  const name = "同名项目 " + Date.now();
  const reader = fixture.reader.user_id;
  const targets = [];
  for (const [team, who] of [
    [scope.team_id, "owner"],
    [fixture.second, "other"],
  ]) {
    const project = await post(
      "prototype/project/create",
      { team_id: team, name, visibility: "restricted" },
      who,
    );
    const target = { team_id: team, asset_id: project.asset_id };
    const grant = await post(
      "acl/grant",
      {
        asset_id: target.asset_id,
        subject_type: "user",
        subject_id: reader,
        permission: "read",
        granted_by: fixture[who].user_id,
      },
      who,
    );
    targets.push({ target, grant: grant.id });
  }
  const [first, second] = targets;
  const page = await profile("reader", undefined, first.target);
  await page.goto(fixture.baseUrl + "/#/prototypes");
  const catalog = page.getByTestId("prototype-project-list");
  await catalog.getByText(first.target.asset_id, { exact: true }).click();
  await page
    .getByTestId("prototype-project-detail")
    .getByText(first.target.asset_id, { exact: true })
    .waitFor();
  await page.locator("._memory-team-switcher-trigger").click();
  await page
    .locator("._memory-team-switcher-item")
    .filter({ hasText: "Team B" })
    .click();
  await catalog.getByText(second.target.asset_id, { exact: true }).waitFor();
  assert.equal(
    await page.getByText(first.target.asset_id, { exact: true }).count(),
    0,
  );
  await catalog.getByText(second.target.asset_id, { exact: true }).click();
  await page
    .getByTestId("prototype-project-detail")
    .getByText(second.target.asset_id, { exact: true })
    .waitFor();
  await post("acl/revoke", { id: second.grant }, "other");
  await page.reload();
  await catalog.getByText(fixture.otherAsset, { exact: true }).waitFor();
  assert.equal(
    await page.getByText(second.target.asset_id, { exact: true }).count(),
    0,
  );
  await page.goto(link("list", second.target));
  await page.getByTestId("claim-config-error").waitFor();
  assert.equal(await page.getByTestId("claim-list").count(), 0);
  console.log(
    "PASS Panel team switch isolates same-name assets and revoked reader cannot reopen by direct URL",
    first.target.asset_id,
    second.target.asset_id,
  );
}
async function main() {
  try {
    const selected = process.argv[3];
    const scenarios = [
      migration,
      migrationEdges,
      crossBrowser,
      initialRace,
      delayedSave,
      panel,
      fixedHistory,
      retryLostReceipt,
      teamSwitch,
    ];
    if (selected && !scenarios.some((scenario) => scenario.name === selected))
      throw new Error("Unknown browser scenario " + selected);
    for (const scenario of scenarios) {
      if (selected && selected !== scenario.name) continue;
      await scenario();
      await Promise.all(contexts.splice(0).map((ctx) => ctx.close()));
    }
  } catch (error) {
    for (const ctx of contexts.slice(-2)) {
      for (const page of ctx.pages()) {
        const body = await page.locator("body").innerText();
        console.error(body.slice(0, 390), body.slice(-650));
      }
    }
    throw error;
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close()));
    fs.rmSync(profiles, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

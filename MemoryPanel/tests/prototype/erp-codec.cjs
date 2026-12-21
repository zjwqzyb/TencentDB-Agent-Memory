// Run with tsx so the adapter comes from the actual ERP checkout under test.
const { readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const [mode, erpRoot, exchangeFile] = process.argv.slice(2);
if (
  !["encode", "verify", "browser"].includes(mode) ||
  !erpRoot ||
  !exchangeFile
)
  throw new Error(
    "Usage: tsx erp-codec.cjs encode|verify|browser ERP_ROOT EXCHANGE_FILE",
  );
const adapter = require(
  path.resolve(erpRoot, "apps/prototype/src/claim/teamSnapshot.ts"),
);
const raw = require("./legacy-claim-keys.json");
const exchange =
  mode !== "encode"
    ? JSON.parse(readFileSync(exchangeFile, "utf8"))
    : { contracts: adapter.CLAIM_CONTRACTS, pages: {} };
for (const [key, encode, decode] of [
  [
    "claim-list",
    adapter.encodeClaimListSnapshot,
    adapter.decodeClaimListSnapshot,
  ],
  [
    "claim-form",
    adapter.encodeClaimFormSnapshot,
    adapter.decodeClaimFormSnapshot,
  ],
]) {
  const original = JSON.parse(raw["prototype:default:" + key + ":v1"]);
  const page = mode !== "encode" ? exchange.pages[key] : encode(original);
  const contracts = {};
  for (const node of page.components) {
    assert.equal(node.contract_version, 1);
    contracts[node.type + "@1"] = exchange.contracts[node.type];
  }
  adapter.assertSupportedSnapshot(page, contracts);
  const decoded = JSON.parse(JSON.stringify(decode(page)));
  if (mode === "browser") {
    assert.deepEqual(JSON.parse(JSON.stringify(encode(decoded))), page);
    if (key === "claim-list") {
      assert.equal(
        decoded.search.find((item) => item.id === "keyword").label,
        "联验查询条件",
      );
      assert.equal(decoded.columns[1].title, "联验索赔编号");
    } else {
      const edit = decoded.pages.edit.form;
      assert.equal(edit.fields[0].label, "联验编辑字段");
      assert.ok(edit.groups.some((group) => group.label === "联验分组"));
      const table = decoded.pages.view.detail.tables.find(
        (entry) => entry.label === "联验明细表",
      );
      assert.equal(table.columns[0].label, "数量");
      assert.equal(table.columns[0].dataIndex, "qty");
    }
  } else {
    assert.deepEqual(decoded, original);
  }
  if (mode === "encode") exchange.pages[key] = page;
  console.log(
    "PASS",
    mode,
    key,
    page.components.length,
    "components, exact ERP configuration",
  );
}
if (mode === "encode") writeFileSync(exchangeFile, JSON.stringify(exchange));

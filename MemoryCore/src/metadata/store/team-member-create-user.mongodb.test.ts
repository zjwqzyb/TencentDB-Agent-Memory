import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoMetadataStore } from "./mongodb-adapter.js";
import { TransactionsRequiredError } from "./interface.js";

let server: MongoMemoryReplSet;
let client: MongoClient;
let sequence = 0;
let dbName = "";

beforeAll(async () => {
  server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  client = await MongoClient.connect(server.getUri());
});

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

function makeStore(useTransactions = true): MongoMetadataStore {
  sequence += 1;
  dbName = `team_member_create_${sequence}`;
  return new MongoMetadataStore(client, dbName, {
    useTransactions,
    ownsClient: false,
  });
}

async function seedTeam(store: MongoMetadataStore) {
  const owner = await store.createUser({
    auth_provider: "local",
    external_id: "owner",
    username: "owner",
  });
  const team = await store.createTeam({ name: "Engineering", owner_user_id: owner.user_id });
  return { owner, team };
}

describe("MongoDB createUserWithTeamMembership transaction", () => {
  it("commits user, default key, and active member together", async () => {
    const store = makeStore();
    await store.init();
    const { team } = await seedTeam(store);

    const created = await store.createUserWithTeamMembership({
      auth_provider: "local",
      external_id: "mongo-created",
      username: "mongo-created",
      team_id: team.team_id,
    });

    expect(created.user).toMatchObject({ user_type: "normal", status: "active" });
    expect(created.member).toMatchObject({ team_id: team.team_id, user_id: created.user.user_id, role: "member", status: "active" });
    expect(await store.getUserByKey(created.default_user_key.key_value)).toMatchObject({
      user_id: created.user.user_id,
    });
    await client.db(dbName).dropDatabase();
  });

  it("fails closed and writes nothing when transactions are disabled", async () => {
    const store = makeStore(false);
    await store.init();
    const { team } = await seedTeam(store);
    const db = client.db(dbName);

    await expect(
      store.createUserWithTeamMembership({
        auth_provider: "local",
        external_id: "mongo-no-tx",
        username: "mongo-no-tx",
        team_id: team.team_id,
      }),
    ).rejects.toMatchObject({
      name: "TransactionsRequiredError",
      code: "transactions_required",
    });

    expect(await db.collection("meta_users").countDocuments({})).toBe(1);
    expect(await db.collection("meta_user_keys").countDocuments({})).toBe(1);
    expect(await db.collection("meta_team_members").countDocuments({})).toBe(1);
    await db.dropDatabase();
  });

  it("rolls back user and key when the member insert is rejected", async () => {
    const store = makeStore();
    await store.init();
    const { team } = await seedTeam(store);
    const db = client.db(store.db.databaseName);
    await db.command({
      collMod: "meta_team_members",
      validator: { role: { $eq: "admin" } },
    });

    await expect(
      store.createUserWithTeamMembership({
        user_id: "usr-mongo-rollback",
        auth_provider: "local",
        external_id: "usr-mongo-rollback",
        username: "mongo-rollback",
        team_id: team.team_id,
      }),
    ).rejects.toThrow();

    expect(await db.collection("meta_users").findOne({ user_id: "usr-mongo-rollback" })).toBeNull();
    expect(await db.collection("meta_user_keys").findOne({ user_id: "usr-mongo-rollback" })).toBeNull();
    expect(await db.collection("meta_team_members").findOne({ user_id: "usr-mongo-rollback" })).toBeNull();
    await db.dropDatabase();
  });

  it("exposes a stable error type for transaction-required deployments", () => {
    const error = new TransactionsRequiredError();
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("transactions_required");
  });
});

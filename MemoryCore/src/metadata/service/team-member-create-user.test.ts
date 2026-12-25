import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService, MetadataError } from "./metadata-service.js";
import { teamMemberCreateUserSchema } from "../router/v3-meta-schemas.js";
import type { V3AuthContext } from "../router/auth.js";

let store: SqliteMetadataStore;
let service: MetadataService;
let ownerId: string;
let teamId: string;

function authContext(userId: string): V3AuthContext {
  return { token: `key-${userId}`, userId, isAdmin: false, isSystemAdmin: false };
}

beforeEach(() => {
  store = new SqliteMetadataStore(":memory:");
  store.init();
  service = new MetadataService(store);
  ownerId = store.createUser({ auth_provider: "local", external_id: "owner", username: "owner" }).user_id;
  teamId = store.createTeam({ name: "Engineering", owner_user_id: ownerId }).team_id;
});

afterEach(() => store.close());

describe("team-member/create-user service boundary", () => {
  it("lets the team owner create a normal active member and returns the initial key once", async () => {
    const result = await service.createTeamMemberUserForCaller(
      { team_id: teamId, username: "alice" },
      authContext(ownerId),
    );

    expect(result).toMatchObject({
      user_id: expect.stringMatching(/^usr-/),
      user_type: "normal",
      username: "alice",
      default_user_key: expect.any(String),
      team_member: {
        team_id: teamId,
        user_id: result.user_id,
        role: "member",
        status: "active",
      },
    });
    expect(await service.verifyAuth(result.default_user_key)).toMatchObject({
      user_id: result.user_id,
      user_type: "normal",
    });
  });

  it("lets an active team admin create a member only in that team", async () => {
    const admin = store.createUser({ auth_provider: "local", external_id: "admin", username: "admin" });
    store.addTeamMember({ team_id: teamId, user_id: admin.user_id, role: "admin" });

    const result = await service.createTeamMemberUserForCaller(
      { team_id: teamId, username: "bob" },
      authContext(admin.user_id),
    );
    expect(await store.getTeamMember(teamId, result.user_id)).toMatchObject({
      role: "member",
      status: "active",
    });
  });

  it("lets an active system_admin use the restricted flow while creating only a normal member", async () => {
    const systemAdmin = store.createUser({
      auth_provider: "local",
      external_id: "system-admin",
      username: "system-admin",
      user_type: "system_admin",
    });

    const result = await service.createTeamMemberUserForCaller(
      { team_id: teamId, username: "global-created" },
      { ...authContext(systemAdmin.user_id), isSystemAdmin: true },
    );

    expect(result.user_type).toBe("normal");
    expect(result.team_member).toMatchObject({ role: "member", status: "active" });
  });

  it("uses the fixed legacy api_key external identity and rejects caller-supplied identity fields", async () => {
    const result = await service.createTeamMemberUserForCaller(
      { team_id: teamId, username: "api-key-user" },
      authContext(ownerId),
    );

    expect(await store.getUserById(result.user_id)).toMatchObject({
      auth_provider: "api_key",
      external_id: "api-key-user",
      username: "api-key-user",
    });

    const parsed = teamMemberCreateUserSchema.safeParse({
      team_id: teamId,
      username: "identity-forged",
      auth_provider: "woa",
      external_id: "forged-id",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a username that already exists as an api_key external identity in another team", async () => {
    const otherOwner = store.createUser({
      auth_provider: "local",
      external_id: "other-owner",
      username: "other-owner",
    });
    const otherTeam = store.createTeam({ name: "Other", owner_user_id: otherOwner.user_id });
    store.createUser({
      auth_provider: "api_key",
      external_id: "shared-name",
      username: "shared-name",
    });
    store.addTeamMember({ team_id: otherTeam.team_id, user_id: otherOwner.user_id, role: "admin" });

    const before = store.countUsers();
    await expect(
      service.createTeamMemberUserForCaller(
        { team_id: teamId, username: "shared-name" },
        authContext(ownerId),
      ),
    ).rejects.toMatchObject({
      code: "external_id_already_exists",
    });
    expect(store.countUsers()).toBe(before);
  });

  it("rejects creating a user for an archived team without writing", async () => {
    store.updateTeam(teamId, { status: "archived" });
    const before = store.countUsers();

    await expect(
      service.createTeamMemberUserForCaller(
        { team_id: teamId, username: "archived-team-user" },
        authContext(ownerId),
      ),
    ).rejects.toMatchObject({ code: "team_archived" });
    expect(store.countUsers()).toBe(before);
  });

  it("rejects normal members, foreign admins, inactive callers, and missing teams without writing", async () => {
    const member = store.createUser({ auth_provider: "local", external_id: "member", username: "member" });
    store.addTeamMember({ team_id: teamId, user_id: member.user_id, role: "member" });

    const otherOwner = store.createUser({ auth_provider: "local", external_id: "other", username: "other" });
    const otherTeam = store.createTeam({ name: "Other", owner_user_id: otherOwner.user_id });
    const inactive = store.createUser({ auth_provider: "local", external_id: "inactive", username: "inactive" });
    store.updateUser(inactive.user_id, { status: "inactive" });

    const before = store.countUsers();
    for (const [ctx, teamIdToUse] of [
      [authContext(member.user_id), teamId],
      [authContext(otherOwner.user_id), teamId],
      [authContext(inactive.user_id), teamId],
      [authContext(ownerId), "team-missing"],
    ] as const) {
      await expect(
        service.createTeamMemberUserForCaller({ team_id: teamIdToUse, username: "denied" }, ctx),
      ).rejects.toBeInstanceOf(MetadataError);
    }
    expect(store.countUsers()).toBe(before);
    expect(store.getTeamMember(otherTeam.team_id, member.user_id)).toBeNull();
  });

  it("keeps global user/create limited to system_admin", () => {
    expect(() => service.assertCanManageUsers(authContext(ownerId))).toThrow(MetadataError);
  });

  it("rejects caller-supplied identity and privilege fields at the schema boundary", () => {
    const parsed = teamMemberCreateUserSchema.safeParse({
      team_id: teamId,
      username: "privileged",
      role: "admin",
      user_id: "usr-forged",
      user_type: "system_admin",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("SQLite createUserWithTeamMembership transaction", () => {
  it("rolls back user and default key when the member insert fails", () => {
    const db = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    db.exec(`
      CREATE TRIGGER reject_new_member
      BEFORE INSERT ON meta_team_members
      WHEN NEW.role = 'member'
      BEGIN
        SELECT RAISE(ABORT, 'member insert rejected');
      END
    `);

    expect(() =>
      store.createUserWithTeamMembership({
        user_id: "usr-rollback",
        auth_provider: "local",
        external_id: "usr-rollback",
        username: "rollback-user",
        team_id: teamId,
      }),
    ).toThrow("member insert rejected");

    expect(store.getUserById("usr-rollback")).toBeNull();
    expect(store.getDefaultUserKey("usr-rollback")).toBeNull();
    expect(store.getTeamMember(teamId, "usr-rollback")).toBeNull();
    expect(store.countUsers()).toBe(1);
  });
});

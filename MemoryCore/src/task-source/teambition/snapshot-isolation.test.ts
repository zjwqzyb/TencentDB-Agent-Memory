import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { MetadataService } from "../../metadata/service/metadata-service.js";
import type { V3AuthContext } from "../../metadata/router/auth.js";
import type {
  AgentEntity,
  AppendParticipationLogInput,
  CreateTaskInput,
  ParticipationLogEntity,
  TaskEntity,
} from "../../metadata/types.js";
import { TaskSourceRegistry } from "../registry.js";
import { IMPORT_AGENT_ID, TaskSourceImportService, readExternalRef } from "../import-service.js";
import { TB_READ_ONLY_TOOLS } from "./types.js";

const ENV_KEYS = [
  "TASK_SOURCE_ENABLED",
  "TASK_SOURCE_TAPD_MCP_URL",
  "TASK_SOURCE_TAPD_SITE_BASE_URL",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]] as const));
let upstreamServer: Server | undefined;

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const server = upstreamServer;
  upstreamServer = undefined;
  if (!server) return;
  server.closeAllConnections();
  server.close();
});

const TAPD_SITE_BASE_URL = "https://tapd.example.test";
const STORY_ROW = {
  id: "11",
  name: "登录改版",
  description: "需求正文",
  owner: "alice;",
  status: "new",
  modified: "2026-12-01 10:00:00",
  detail_link: `${TAPD_SITE_BASE_URL}/tapd_fe/ws-1/story/detail/11`,
};
const TASK_ROW = {
  id: "22",
  name: "接口联调",
  description: "",
  owner: "outsider;",
  status: "status_3",
  modified: "2026-12-02 10:00:00",
};

interface UpstreamRequest {
  toolName: string;
  toolArgs: Record<string, unknown>;
  authorization: string | undefined;
}

/** 用本地 HTTP 服务模拟 TAPD MCP 网关，按 external_id 回放详情行。 */
function startTapdUpstream(rowsByExternalId: Record<string, Record<string, unknown>>) {
  const requests: UpstreamRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as {
        id?: number;
        params?: { arguments?: { tool_name?: string; tool_args?: Record<string, unknown> } };
      };
      const toolName = String(body.params?.arguments?.tool_name ?? "");
      const toolArgs = body.params?.arguments?.tool_args ?? {};
      requests.push({ toolName, toolArgs, authorization: req.headers.authorization });
      const row = rowsByExternalId[String(toolArgs.id)];
      const text = JSON.stringify({ data: row ? [row] : [] });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text }] },
        }),
      );
    });
  });
  return new Promise<{ url: string; requests: UpstreamRequest[] }>((resolve, reject) => {
    // 监听失败必须立即落地：沙箱禁止绑定回环端口时若不 reject，测试会空等到超时。
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      upstreamServer = server;
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/mcp`, requests });
    });
  });
}

/** 内存版 MetadataService：只实现导入链路用到的门控、落库和参与记录。 */
function createFakeMetadataService(
  teamMembers: Set<string>,
  usersByProvider: Record<string, Record<string, string>>,
) {
  const agents = new Map<string, AgentEntity>();
  const tasks: TaskEntity[] = [];
  const logs: ParticipationLogEntity[] = [];
  const calls: string[] = [];
  let taskSeq = 0;

  const svc = {
    async assertExternalTaskImportAllowed(teamId: string, ctx: V3AuthContext) {
      calls.push(`gate:${teamId}`);
      if (!teamMembers.has(`${teamId}:${ctx.userId}`)) throw new Error("not a team member");
    },
    rawStore: {
      async getAgentById(agentId: string) {
        calls.push(`agent:get:${agentId}`);
        return agents.get(agentId) ?? null;
      },
      async createAgent(input: Record<string, unknown>) {
        calls.push(`agent:create:${String(input.agent_id)}`);
        const now = new Date().toISOString();
        const agent = {
          ...input,
          created_at: now,
          updated_at: now,
          metadata_json: "{}",
        } as AgentEntity;
        agents.set(agent.agent_id, agent);
        return agent;
      },
      async getUserByUsername(provider: string, username: string) {
        const userId = usersByProvider[provider]?.[username];
        return userId ? { user_id: userId } : null;
      },
    },
    async createTaskForCaller(input: CreateTaskInput, ctx: V3AuthContext) {
      calls.push(`task:create:${input.title}`);
      if (!teamMembers.has(`${input.team_id}:${ctx.userId}`)) throw new Error("not a team member");
      const now = new Date().toISOString();
      const task: TaskEntity = {
        task_id: `task-${++taskSeq}`,
        team_id: input.team_id,
        creator_user_id: input.creator_user_id,
        title: input.title,
        description: input.description ?? null,
        source_type: input.source_type ?? "manual",
        source_url: input.source_url ?? null,
        status: "running",
        auto_assign_floating_assets: false,
        created_at: now,
        updated_at: now,
        metadata_json: input.metadata_json ?? "{}",
      };
      tasks.push(task);
      return task;
    },
    async appendParticipationLog(input: AppendParticipationLogInput) {
      calls.push(`log:${input.task_id}:${input.user_id}`);
      if (!agents.has(input.agent_id)) throw new Error(`agent_not_found: ${input.agent_id}`);
      const now = new Date().toISOString();
      const log = {
        id: `log-${logs.length + 1}`,
        ...input,
        created_at: now,
        updated_at: now,
      } as ParticipationLogEntity;
      logs.push(log);
      return log;
    },
  };
  return { svc: svc as unknown as MetadataService, agents, tasks, logs, calls };
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

async function runFirstTapdImport(skip: (note?: string) => never) {
  process.env.TASK_SOURCE_ENABLED = "tapd";
  const upstream = await startTapdUpstream({ "11": STORY_ROW, "22": TASK_ROW }).catch(
    (err: unknown) => {
      // 仅 EPERM（沙箱禁止绑定回环端口）跳过；其他监听错误直接失败，不吞掉。
      if (isErrnoException(err) && err.code === "EPERM") {
        skip("loopback listen denied (EPERM): TAPD import needs a local mock upstream");
      }
      throw err;
    },
  );
  process.env.TASK_SOURCE_TAPD_MCP_URL = upstream.url;
  process.env.TASK_SOURCE_TAPD_SITE_BASE_URL = TAPD_SITE_BASE_URL;
  const fake = createFakeMetadataService(
    new Set(["team-test:usr-1"]),
    { api_key: { alice: "usr-alice" } },
  );
  const service = new TaskSourceImportService(fake.svc);
  const ctx = {
    token: "synthetic-key",
    userId: "usr-1",
    isAdmin: false,
    isSystemAdmin: false,
  } as V3AuthContext;
  const items = [
    { external_id: "11", item_type: "story", scope: "ws-1" },
    { external_id: "22", item_type: "task", scope: "ws-1" },
  ];
  const result = await service.import(
    "tapd",
    "team-test",
    items,
    { kind: "bearer", secret: "synthetic-token" },
    ctx,
  );
  return { upstream, fake, service, ctx, items, result };
}

describe("Teambition snapshot isolation", () => {
  it("never exposes Teambition through the snapshot import registry", () => {
    process.env.TASK_SOURCE_ENABLED = "tapd,teambition";
    expect(TaskSourceRegistry.list().map((provider) => provider.id)).toEqual(["tapd"]);
    expect(() => TaskSourceRegistry.get("teambition")).toThrow(/not available/);
  });

  it("rejects snapshot import for Teambition before any store access", async () => {
    process.env.TASK_SOURCE_ENABLED = "teambition";
    const service = new TaskSourceImportService({
      assertExternalTaskImportAllowed: async () => undefined,
    } as never);
    await expect(
      service.import(
        "teambition",
        "team-test",
        [{ external_id: "1", item_type: "task", scope: "proj-a" }],
        { kind: "bearer", secret: "synthetic" },
        { token: "", isAdmin: false, isSystemAdmin: false } as never,
      ),
    ).rejects.toMatchObject({ code: "task_source_not_found" });
  });

  it("only lists the five verified read-only tools", () => {
    expect([...TB_READ_ONLY_TOOLS]).toEqual([
      "teambition.user.me",
      "teambition.project.query",
      "teambition.project.task-query",
      "teambition.task.query",
      "teambition.task.tfs-available",
    ]);
    for (const tool of TB_READ_ONLY_TOOLS) {
      expect(tool).not.toMatch(/create|update|delete|comment|remove|archive/i);
    }
  });
});

describe("TAPD snapshot import", () => {
  it("imports items through the real import service with identity, metadata and participation", async (ctx) => {
    const { upstream, fake, result } = await runFirstTapdImport((note) => ctx.skip(note));

    expect(result.failed).toEqual([]);
    expect(result.created).toEqual([
      { external_id: "11", task_id: "task-1" },
      { external_id: "22", task_id: "task-2" },
    ]);

    // 内部 task_id 由 Memhub 生成，外部身份只保存在 metadata_json.external。
    expect(fake.tasks.map((task) => task.task_id)).toEqual(["task-1", "task-2"]);
    expect(fake.tasks.every((task) => task.source_type === "external")).toBe(true);
    expect(readExternalRef(fake.tasks[0])).toEqual({
      provider: "tapd",
      item_type: "story",
      external_id: "11",
      scope: "ws-1",
    });
    expect(readExternalRef(fake.tasks[1])).toEqual({
      provider: "tapd",
      item_type: "task",
      external_id: "22",
      scope: "ws-1",
    });

    // story 沿用上游 detail_link；task 无 detail_link，按站点根构造详情页。
    expect(fake.tasks[0]).toMatchObject({
      creator_user_id: "usr-1",
      title: "登录改版",
      description: "需求正文",
      source_url: STORY_ROW.detail_link,
    });
    expect(fake.tasks[1]).toMatchObject({
      creator_user_id: "usr-1",
      title: "接口联调",
      description: null,
      source_url: `${TAPD_SITE_BASE_URL}/tapd_fe/ws-1/task/detail/22`,
    });

    // TAPD 处理人映射为 Memhub 用户；映射不到时跳过参与记录且不阻断导入。
    expect(fake.logs).toHaveLength(1);
    expect(fake.logs[0]).toMatchObject({
      team_id: "team-test",
      task_id: "task-1",
      agent_id: IMPORT_AGENT_ID,
      user_id: "usr-alice",
      source: "task-import",
      metadata_json: JSON.stringify({ provider: "tapd" }),
    });
    // 导入产生的参与记录只挂在哨兵 agent 下，不会为 TAPD 处理人创建 Agent 身份。
    expect([...fake.agents.keys()]).toEqual([IMPORT_AGENT_ID]);
    expect(fake.agents.get(IMPORT_AGENT_ID)).toMatchObject({
      team_id: "team-test",
      owner_user_id: "usr-1",
      name: "外部任务导入",
    });
    // 门控先于哨兵 agent 和任务写入，哨兵 agent 只创建一次。
    expect(fake.calls.slice(0, 4)).toEqual([
      "gate:team-test",
      "agent:get:external-import",
      "agent:create:external-import",
      "task:create:登录改版",
    ]);
    expect(fake.calls.filter((call) => call.startsWith("agent:create:"))).toHaveLength(1);

    // 上游调用参数保持字符串 ID，令牌只出现在 Authorization 头，不落入任务数据。
    expect(upstream.requests).toEqual([
      {
        toolName: "stories_get",
        toolArgs: { workspace_id: "ws-1", id: "11" },
        authorization: "Bearer synthetic-token",
      },
      {
        toolName: "tasks_get",
        toolArgs: { workspace_id: "ws-1", id: "22" },
        authorization: "Bearer synthetic-token",
      },
    ]);
    expect(JSON.stringify(fake.tasks)).not.toContain("synthetic-token");
    expect(JSON.stringify(fake.logs)).not.toContain("synthetic-token");
  }, 20_000);

  it("keeps imported history when the same item is re-imported and the source is disabled", async (testCtx) => {
    const { fake, service, ctx, items, result } = await runFirstTapdImport((note) => testCtx.skip(note));
    expect(result.created).toHaveLength(2);
    const originalTask = structuredClone(fake.tasks[0]);
    const originalLogs = structuredClone(fake.logs);

    // 重复导入生成新的内部任务，不覆盖也不删除既有快照和参与记录。
    const second = await service.import(
      "tapd",
      "team-test",
      [items[0]],
      { kind: "bearer", secret: "synthetic-token" },
      ctx,
    );

    expect(second.failed).toEqual([]);
    expect(second.created).toEqual([{ external_id: "11", task_id: "task-3" }]);
    expect(fake.tasks).toHaveLength(3);
    expect(fake.tasks[0]).toEqual(originalTask);
    expect(fake.logs.slice(0, originalLogs.length)).toEqual(originalLogs);
    expect(readExternalRef(fake.tasks[2])).toEqual(readExternalRef(fake.tasks[0]));
    // 哨兵 agent 在重复导入时复用，不重复建档。
    expect(fake.calls.filter((call) => call.startsWith("agent:create:"))).toHaveLength(1);

    // 停用 TAPD 后无法再发起快照导入，但已导入任务的身份和来源链接仍可追溯。
    process.env.TASK_SOURCE_ENABLED = "teambition";
    expect(() => TaskSourceRegistry.get("tapd")).toThrow(/not available/);
    expect(readExternalRef(fake.tasks[0])).toEqual({
      provider: "tapd",
      item_type: "story",
      external_id: "11",
      scope: "ws-1",
    });
    expect(fake.tasks[0].source_url).toBe(STORY_ROW.detail_link);
  }, 20_000);
});

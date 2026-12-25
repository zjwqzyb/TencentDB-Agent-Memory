/**
 * 内核 /v3/meta/* 公开 action 列表（v3.2：55 条，不含 internal）。
 * 注：agent-fixed-asset/* 仍在 META_ACTIONS 登记但公开 proxy 501 NOT_IN_SCOPE；
 * Control 业务路由可通过 metaKernel.invoke 直调。
 */

export const META_LIST_ACTIONS = new Set([
  'user/list',
  'user-key/list',
  'team/list',
  'team-member/list',
  'agent/list',
  'issue/list',
  'task/list',
  'task-agent/list',
  'asset/list',
  'asset/list-accessible',
  'agent-fixed-asset/list',
  'agent-fixed-asset/list-with-detail',
  // summary-by-agents 非分页 list 信封，不进 META_LIST_ACTIONS
  'acl/list',
  'participation-log/list',
]);

export const META_ACTIONS = [
  'user/create',
  // 姊妹接口：admin 建号时显式指定 user_key，其他行为与 user/create 完全对称。
  'user/create-with-key',
  'user/get',
  'user/delete',
  'user/list',
  'user-key/create',
  'user-key/list',
  'user-key/get',
  'user-key/revoke',
  'user-key/update',
  'team/create',
  'team/get',
  'team/update',
  'team/delete',
  'team/list',
  'team-member/create-user',
  'team-member/add',
  'team-member/remove',
  'team-member/list',
  'team-member/get',
  'agent/create',
  'agent/get',
  'agent/update',
  'agent/delete',
  'agent/list',
  'agent/archive',
  'agent/set-default-template',
  'agent/get-default-template',
  'prototype/project/create',
  'prototype/project/list',
  'prototype/project/get',
  'prototype/page/list',
  'prototype/page/history',
  'prototype/page/get',
  'prototype/page/save',
  'prototype/page/restore',
  'prototype/contract/get',
  'prototype/contract/publish',
  'issue/create',
  'issue/get',
  'issue/update',
  'issue/comment',
  'task/create',
  'task/get',
  'task/update',
  'task/delete',
  'issue/list',
  'task/list',
  'task/archive',
  'task-agent/link',
  'task-agent/unlink',
  'task-agent/list',
  'participation-log/append',
  'participation-log/list',
  'asset/create',
  'asset/get',
  'asset/update',
  'asset/delete',
  'asset/list',
  'asset/list-accessible',
  'asset/touch-usage',
  'memory-publication/get',
  'memory-publication/update',
  'memory-injection/get',
  'memory-injection/update',
  'agent-fixed-asset/set',
  'agent-fixed-asset/list',
  'agent-fixed-asset/list-with-detail',
  'agent-fixed-asset/summary-by-agents',
  'acl/grant',
  'acl/revoke',
  'acl/list',
  'acl/check',
  // Instance extraction model draft management (system_admin enforced by Core).
  'instance-upstream/extraction/get',
  'instance-upstream/extraction/create',
  'instance-upstream/extraction/update',
  // 未保存配置的连通性探针由 Panel 本地执行（system_admin enforced in Panel），
  // 不转发内核：表单留空 Key 时需由 Panel 在服务端复用已存 Key。
  'instance-upstream/extraction/test',
  // 启用/停用受管模型：Core 侧强制 system_admin + 必填 expected_version + 测试证据门禁。
  'instance-upstream/extraction/enable',
  'instance-upstream/extraction/disable',
  // 启用后 KS 同步失败的手动恢复入口（Panel 本地处理，不转发内核）。
  'instance-upstream/extraction/resync-knowledge',
  // 模型 ID 下拉框：按当前表单（或已存 Key）拉取供应商可用模型（Panel 本地处理）。
  'instance-upstream/extraction/models',
  'auth/verify',
  'instance-quota/get',
  'config/user/get',
  'config/user/set',
  // UserSessionDefault (v3.3) — 用户级 session 默认 (team, agent, task) 三元组
  // 详见 MemoryProxy/docs/design/2026-10-10-user-session-default-design.md
  'user-session-default/get',
  'user-session-default/set',
  'user-session-default/delete',
] as const;

export type MetaAction = (typeof META_ACTIONS)[number];

/**
 * 暂未开放给面板的 action 前缀。
 *
 * asset/* 已放开：skill「分配到 Agent」走授权接口（acl/grant）时，需先把 skill
 * 登记为 meta 资产（asset/create，owner=当前登录用户），再授予目标 agent use 权限。
 * agent-fixed-asset/*（运行时固定注入绑定）仍暂不开放。
 */
const NOT_IN_SCOPE_PREFIXES = ['agent-fixed-asset/'] as const;

export function isNotInScopeAction(action: string): boolean {
  return NOT_IN_SCOPE_PREFIXES.some((prefix) => action.startsWith(prefix));
}

export const ALLOWED_PANEL_ACTIONS = new Set(
  META_ACTIONS.filter((action) => !isNotInScopeAction(action)),
);

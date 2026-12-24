import type { Context, Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { PanelDeps } from '../../panel-deps.js';
import type { TeambitionCaller } from '../../teambition/contracts.js';
import { PanelTeambitionError, statusForTeambitionCode } from '../../teambition/contracts.js';
import {
  readTeambitionBrowserCookie,
  teambitionBrowserCookie,
  teambitionExpiredBrowserCookie,
} from '../../teambition/service.js';
import { respondControlError } from '../envelope.js';
import { validatePanelMetaHeaders } from '../middleware/validate-panel-headers.js';
import { parseTeambitionIssueRequest } from '../../teambition/issue-request.js';
import { containsCredentialLikeReason } from '../../teambition/reason-validation.js';

type TeambitionBody = { team_id?: unknown };

function callerFrom(c: Context, body: TeambitionBody): TeambitionCaller {
  const teamId = body.team_id;
  const panelMeta = c.get('panelMeta');
  if (typeof teamId !== 'string' || !teamId || teamId.length > 200 || /\s/.test(teamId)) {
    throw new PanelTeambitionError('MISSING_TEAM_ID', 400);
  }
  return {
    instanceId: panelMeta.instanceId,
    userKey: panelMeta.userKey ?? '',
    teamId,
  };
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json() as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function ok<T>(c: Context, data: T): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({
    code: 0,
    message: 'ok',
    request_id: c.get('reqId') ?? '',
    data,
  });
}

function optionalId(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value;
}

function requiredId(body: Record<string, unknown>, key: string): string {
  const value = optionalId(body, key);
  if (!value) throw new PanelTeambitionError(`MISSING_${key.toUpperCase()}`, 400);
  return value;
}

function requiredProject(body: Record<string, unknown>): string {
  const value = body.project;
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new PanelTeambitionError('INVALID_PROJECT', 400);
  }
  return value;
}

function requiredStringArray(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item || /\s/.test(item))) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value as string[];
}

function optionalStringArray(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (value === undefined) return [];
  return requiredStringArray(body, key);
}

function optionalReason(body: Record<string, unknown>): string | undefined {
  const value = body.pending_write_reason;
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length > 500 ||
    containsCredentialLikeReason(value)
  ) {
    throw new PanelTeambitionError('INVALID_PENDING_WRITE_REASON', 400);
  }
  return value;
}

function requiredNullableId(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (value === null) return null;
  return requiredId(body, key);
}

function managementMigrationRequestId(c: Context, body: Record<string, unknown>): string {
  if (body.request_id !== undefined) return requiredId(body, 'request_id');
  const requestId = c.req.header('x-request-id');
  return requestId && requestId.length <= 200 && !/\s/.test(requestId)
    ? requestId
    : randomUUID();
}

function requiredVersion(body: Record<string, unknown>): number {
  const value = body.version;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new PanelTeambitionError('INVALID_VERSION', 400);
  }
  return value as number;
}

function requiredExpectedRevision(body: Record<string, unknown>): number {
  const value = body.expected_revision;
  if (value === undefined) {
    throw new PanelTeambitionError('MISSING_EXPECTED_REVISION', 400);
  }
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new PanelTeambitionError('INVALID_EXPECTED_REVISION', 400);
  }
  return value as number;
}

function requiredRevisionForKey(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (value === undefined) {
    throw new PanelTeambitionError(`MISSING_${key.toUpperCase()}`, 400);
  }
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value as number;
}

const ISSUE_STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);

function requiredStage(body: Record<string, unknown>): string {
  const value = body.stage;
  if (value === undefined) throw new PanelTeambitionError('MISSING_STAGE', 400);
  if (typeof value !== 'string' || !ISSUE_STAGES.has(value)) {
    throw new PanelTeambitionError('INVALID_STAGE', 400);
  }
  return value;
}

function requiredStatusMap(
  body: Record<string, unknown>,
  key = 'status_map',
): Record<string, string> {
  const value = body[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PanelTeambitionError('MISSING_STATUS_MAP', 400);
  }
  return value as Record<string, string>;
}

function failure(c: Context, err: unknown): Response {
  if (err instanceof PanelTeambitionError) {
    if (err.details) {
      return c.json(
        {
          code: err.status,
          message: err.code,
          request_id: c.get('reqId') ?? '',
          data: err.details,
        },
        err.status as never,
      );
    }
    return respondControlError(c, err.status, err.code);
  }
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    const code = err.code;
    if (code.startsWith('tb_')) {
      return respondControlError(c, statusForTeambitionCode(code), code.toUpperCase());
    }
  }
  return respondControlError(c, 502, 'TB_UPSTREAM_ERROR');
}

async function run<T>(c: Context, deps: PanelDeps, operation: () => Promise<T>): Promise<Response> {
  if (!deps.teambition) return respondControlError(c, 503, 'TB_NOT_CONFIGURED');
  try {
    return ok(c, await operation());
  } catch (err) {
    return failure(c, err);
  }
}

export function registerTeambitionRoutes(api: Hono, deps: PanelDeps): void {
  const auth = validatePanelMetaHeaders(deps);

  api.post('/teambition/status', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.status(callerFrom(c, body)));
  });

  api.post('/teambition/status-names', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.statusNames(callerFrom(c, body)));
  });

  api.post('/teambition/admin/status', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.managementStatus(callerFrom(c, body)));
  });

  api.post('/teambition/admin/management-migration/preview', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.managementMigrationPreview(callerFrom(c, body), {
        ...(body.target_project_id === undefined
          ? {}
          : { targetProjectId: optionalId(body, 'target_project_id') }),
      }),
    );
  });

  api.post('/teambition/admin/management-migration', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.managementMigrationCommit(callerFrom(c, body), {
        requestId: managementMigrationRequestId(c, body),
        targetProjectId: requiredId(body, 'target_project_id'),
        expectedOrganizationId: requiredId(body, 'expected_organization_id'),
        expectedProjectIds: requiredStringArray(body, 'expected_project_ids'),
        confirmedRemovedProjectIds: requiredStringArray(body, 'confirmed_removed_project_ids'),
        expectedStatusMappingRevision: requiredRevisionForKey(body, 'expected_status_mapping_revision'),
        pendingWriteConfirmationIds: optionalStringArray(body, 'pending_write_confirmation_ids'),
        ...(optionalReason(body) === undefined ? {} : { pendingWriteReason: optionalReason(body) }),
      }),
    );
  });

  api.post('/teambition/admin/management-rollback/preview', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.managementRollbackPreview(callerFrom(c, body)),
    );
  });

  api.post('/teambition/admin/management-rollback', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.managementRollbackCommit(callerFrom(c, body), {
        requestId: managementMigrationRequestId(c, body),
        expectedRevision: requiredExpectedRevision(body),
        expectedMigrationRequestId: requiredId(body, 'expected_migration_request_id'),
        expectedOrganizationId: requiredId(body, 'expected_organization_id'),
        expectedProjectIds: requiredStringArray(body, 'expected_project_ids'),
        expectedDefaultProjectId: requiredNullableId(body, 'expected_default_project_id'),
        expectedStatusMap: requiredStatusMap(body, 'expected_status_map'),
        confirmedProjectIds: requiredStringArray(body, 'confirmed_project_ids'),
        pendingWriteConfirmationIds: optionalStringArray(body, 'pending_write_confirmation_ids'),
        ...(optionalReason(body) === undefined ? {} : { pendingWriteReason: optionalReason(body) }),
      }),
    );
  });

  api.post('/teambition/admin/activation/preview', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.activationPreview(callerFrom(c, body), {
      candidateId: requiredId(body, 'candidate_id'),
      version: requiredVersion(body),
    }));
  });

  api.post('/teambition/admin/activation/activate', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.activate(callerFrom(c, body), {
      candidateId: requiredId(body, 'candidate_id'),
      version: requiredVersion(body),
      expectedRevision: requiredExpectedRevision(body),
      requestId: c.get('reqId') ?? randomUUID(),
    }));
  });

  api.post('/teambition/admin/activation/audit', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.activationAudit(callerFrom(c, body), {
      ...(body.request_id === undefined ? {} : { requestId: optionalId(body, 'request_id') }),
    }));
  });

  api.post('/teambition/status-defaults', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.statusDefaults.view(callerFrom(c, body)));
  });

  api.post('/teambition/status-mapping', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.statusMappings.view(callerFrom(c, body)));
  });

  api.post('/teambition/admin/status-mapping/publish', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.statusMappings.publish(callerFrom(c, body), {
        expectedRevision: requiredExpectedRevision(body),
        requestId: requiredId(body, 'request_id'),
        statusMap: requiredStatusMap(body),
      }),
    );
  });

  api.post('/teambition/admin/status-mapping/verify', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.statusMappings.verify(callerFrom(c, body), {
        expectedRevision: requiredExpectedRevision(body),
        statusMap: requiredStatusMap(body),
      }),
    );
  });

  api.post('/teambition/admin/status-mapping/audit', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.statusMappings.audit(callerFrom(c, body), {
        ...(body.request_id === undefined ? {} : { requestId: optionalId(body, 'request_id') }),
      }),
    );
  });

  api.post('/teambition/admin/status-defaults', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.statusDefaults.set(callerFrom(c, body), {
        stage: requiredStage(body) as never,
        statusId: requiredId(body, 'status_id'),
      }),
    );
  });

  api.post('/teambition/admin/status-defaults/clear', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.statusDefaults.clear(callerFrom(c, body), {
        stage: requiredStage(body) as never,
      }),
    );
  });

  api.post('/teambition/admin/candidates', auth, async (c) => {
    const body = await readBody(c);
    const result = await run(c, deps, async () => {
      const started = await deps.teambition!.startCandidate(callerFrom(c, body), {
        project: requiredProject(body),
        ...(body.organization_id === undefined
          ? {}
          : { organizationId: optionalId(body, 'organization_id') }),
      });
      c.header(
        'Set-Cookie',
        teambitionBrowserCookie(
          started.browserToken,
          deps.config.auth.sessionSecure,
          deps.config.teambition.stateTtlSeconds,
        ),
      );
      return {
        candidate_id: started.candidate_id,
        version: started.version,
        status: started.status,
        expires_at: started.expires_at,
        authorization_url: started.authorization_url,
      };
    });
    c.header('Cache-Control', 'no-store');
    return result;
  });

  api.post('/teambition/admin/candidates/current', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.currentCandidate(callerFrom(c, body)));
  });

  api.post('/teambition/admin/candidates/confirm', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.confirmCandidate(callerFrom(c, body), {
      candidateId: requiredId(body, 'candidate_id'),
      version: requiredVersion(body),
    }));
  });

  api.post('/teambition/admin/candidates/cancel', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.cancelCandidate(callerFrom(c, body), {
      candidateId: requiredId(body, 'candidate_id'),
      version: requiredVersion(body),
    }));
  });

  api.post('/teambition/start', auth, async (c) => {
    const body = await readBody(c);
    const result = await run(c, deps, async () => {
      const started = await deps.teambition!.start(callerFrom(c, body));
      if ('authorization_url' in started) {
        c.header(
          'Set-Cookie',
          teambitionBrowserCookie(
            started.browserToken,
            deps.config.auth.sessionSecure,
            deps.config.teambition.stateTtlSeconds,
          ),
        );
        return { authorization_url: started.authorization_url };
      }
      return started;
    });
    c.header('Cache-Control', 'no-store');
    return result;
  });

  api.post('/teambition/disconnect', auth, async (c) => {
    const body = await readBody(c);
    c.header('Set-Cookie', teambitionExpiredBrowserCookie(deps.config.auth.sessionSecure));
    const result = await run(c, deps, async () => deps.teambition!.disconnect(callerFrom(c, body)));
    return result;
  });

  api.post('/teambition/projects', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => {
      const projectId = optionalId(body, 'project_id');
      return deps.teambition!.listProjects(callerFrom(c, body), projectId);
    });
  });

  api.post('/teambition/tasks', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => {
      const projectId = optionalId(body, 'project_id');
      if (!projectId) throw new PanelTeambitionError('MISSING_PROJECT_ID', 400);
      const pageSize = body.page_size ?? body.pageSize;
      const pageToken = body.page_token ?? body.pageToken;
      if (pageSize !== undefined && (!Number.isInteger(pageSize) || (pageSize as number) < 1)) {
        throw new PanelTeambitionError('INVALID_PAGE_SIZE', 400);
      }
      if (pageToken !== undefined && (typeof pageToken !== 'string' || pageToken.length > 2000)) {
        throw new PanelTeambitionError('INVALID_PAGE_TOKEN', 400);
      }
      return deps.teambition!.listTasks(callerFrom(c, body), {
        projectId,
        ...(pageSize === undefined ? {} : { pageSize: pageSize as number }),
        ...(pageToken === undefined ? {} : { pageToken: pageToken as string }),
      });
    });
  });

  api.post('/teambition/task', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => {
      const taskId = optionalId(body, 'task_id');
      if (!taskId) throw new PanelTeambitionError('MISSING_TASK_ID', 400);
      return deps.teambition!.getTask(
        callerFrom(c, body),
        taskId,
        optionalId(body, 'project_id'),
      );
    });
  });

  api.post('/teambition/bind', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.bind(callerFrom(c, body), {
      agentId: requiredId(body, 'agent_id'),
      projectId: requiredId(body, 'project_id'),
      externalId: requiredId(body, 'external_id'),
      updated: requiredId(body, 'updated'),
      ...(body.session_id === undefined ? {} : { sessionId: optionalId(body, 'session_id') }),
    }));
  });

  api.post('/teambition/context', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.context(callerFrom(c, body), {
      agentId: requiredId(body, 'agent_id'),
      taskId: requiredId(body, 'task_id'),
      ...(body.session_id === undefined ? {} : { sessionId: optionalId(body, 'session_id') }),
    }));
  });

  api.post('/teambition/resolve', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => deps.teambition!.resolve(callerFrom(c, body), {
      agentId: requiredId(body, 'agent_id'),
      taskId: requiredId(body, 'task_id'),
      ...(body.session_id === undefined ? {} : { sessionId: optionalId(body, 'session_id') }),
    }));
  });

  api.post('/teambition/issue', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => {
      const request = parseTeambitionIssueRequest(body);
      return deps.teambition!.collaboration.issue(callerFrom(c, body), request);
    });
  });

  api.post('/teambition/trace', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.collaboration.trace(callerFrom(c, body), {
        taskId: requiredId(body, 'task_id'),
        agentId: requiredId(body, 'agent_id'),
      }),
    );
  });

  api.get('/teambition/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Set-Cookie', teambitionExpiredBrowserCookie(deps.config.auth.sessionSecure));
    const location = deps.teambition
      ? (await deps.teambition.callback({
          state: c.req.query('state'),
          code: c.req.query('code'),
          iss: c.req.query('iss'),
          error: c.req.query('error'),
          browserToken: readTeambitionBrowserCookie(c.req.header('cookie')),
        })).location
      : '/#/?teambition=error&reason=disabled';
    return c.redirect(location, 302);
  });
}

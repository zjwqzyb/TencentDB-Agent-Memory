import type { Context, Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { PanelDeps } from '../../panel-deps.js';
import type { TeambitionCaller } from '../../teambition/contracts.js';
import { PanelTeambitionError, statusForTeambitionCode } from '../../teambition/contracts.js';
import { containsCredentialLikeReason } from '../../teambition/reason-validation.js';
import { respondControlError } from '../envelope.js';
import { validatePanelMetaHeaders } from '../middleware/validate-panel-headers.js';

type TeambitionBody = { team_id?: unknown };
const CONFIRMATION_ID = /^[0-9a-f]{64}$/;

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
    return body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function ok<T>(c: Context, data: T): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({
    code: 0,
    message: 'ok',
    request_id: c.get('reqId') ?? c.req.header('x-request-id') ?? '',
    data,
  });
}

function optionalProject(body: Record<string, unknown>): string | undefined {
  const value = body.project_id;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError('INVALID_PROJECT_ID', 400);
  }
  return value;
}

function requiredProject(body: Record<string, unknown>, key = 'project_id'): string {
  const value = body[key];
  if (value === undefined) {
    throw new PanelTeambitionError(`MISSING_${key.toUpperCase()}`, 400);
  }
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value;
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

function optionalVersion(body: Record<string, unknown>): number | undefined {
  const value = body.candidate_version;
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new PanelTeambitionError('INVALID_CANDIDATE_VERSION', 400);
  }
  return value as number;
}

function requiredConfirmationId(body: Record<string, unknown>): string {
  const value = body.confirmation_id;
  if (typeof value !== 'string' || !CONFIRMATION_ID.test(value)) {
    throw new PanelTeambitionError('INVALID_CONFIRMATION_ID', 400);
  }
  return value;
}

function optionalReason(body: Record<string, unknown>): string | undefined {
  const value = body.reason;
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 500 ||
    containsCredentialLikeReason(value)
  ) {
    throw new PanelTeambitionError('INVALID_REASON', 400);
  }
  return value;
}

function optionalRequestId(c: Context): string {
  const value = c.req.header('x-request-id');
  return value && value.length <= 200 && !/\s/.test(value) ? value : randomUUID();
}

function optionalId(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value;
}

function failure(c: Context, err: unknown): Response {
  if (err instanceof PanelTeambitionError) {
    if (err.details) {
      return c.json(
        {
          code: err.status,
          message: err.code,
          request_id: c.get('reqId') ?? c.req.header('x-request-id') ?? '',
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

async function run<T>(
  c: Context,
  deps: PanelDeps,
  operation: () => Promise<T>,
): Promise<Response> {
  if (!deps.teambition) return respondControlError(c, 503, 'TB_NOT_CONFIGURED');
  try {
    return ok(c, await operation());
  } catch (err) {
    return failure(c, err);
  }
}

export function registerTeambitionChangePreviewRoutes(api: Hono, deps: PanelDeps): void {
  const auth = validatePanelMetaHeaders(deps);

  api.post('/teambition/admin/change/preview', auth, async (c) => {
    const body = await readBody(c);
    const projectId = optionalProject(body);
    return run(c, deps, async () =>
      deps.teambition!.collaboration.changeImpactPreview(callerFrom(c, body), {
        ...(projectId === undefined ? {} : { projectId }),
      }),
    );
  });

  api.post('/teambition/admin/change/confirm', auth, async (c) => {
    const body = await readBody(c);
    const projectId = optionalProject(body);
    return run(c, deps, async () => {
      const reason = optionalReason(body);
      return deps.teambition!.collaboration.confirmChangeImpact(callerFrom(c, body), {
        confirmationId: requiredConfirmationId(body),
        ...(projectId === undefined ? {} : { projectId }),
        ...(reason === undefined ? {} : { reason }),
        requestId: optionalRequestId(c),
      });
    });
  });

  api.post('/teambition/admin/change/apply', auth, async (c) => {
    const body = await readBody(c);
    const candidateId = optionalId(body, 'candidate_id');
    const candidateVersion = optionalVersion(body);
    return run(c, deps, async () => {
      const reason = optionalReason(body);
      return deps.teambition!.changeProject(callerFrom(c, body), {
        projectId: requiredProject(body),
        targetProjectId: requiredProject(body, 'target_project_id'),
        confirmationId: requiredConfirmationId(body),
        expectedRevision: requiredExpectedRevision(body),
        requestId: optionalRequestId(c),
        ...(candidateId === undefined ? {} : { candidateId }),
        ...(candidateVersion === undefined ? {} : { candidateVersion }),
        ...(reason === undefined ? {} : { reason }),
      });
    });
  });

  api.post('/teambition/admin/change/target', auth, async (c) => {
    const body = await readBody(c);
    const candidateId = optionalId(body, 'candidate_id');
    const candidateVersion = optionalVersion(body);
    return run(c, deps, async () =>
      deps.teambition!.changeTargetPreview(callerFrom(c, body), {
        targetProjectId: requiredProject(body, 'target_project_id'),
        ...(candidateId === undefined ? {} : { candidateId }),
        ...(candidateVersion === undefined ? {} : { candidateVersion }),
      }),
    );
  });

  api.post('/teambition/admin/change/disconnect', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () => {
      const reason = optionalReason(body);
      return deps.teambition!.disconnectAssociation(callerFrom(c, body), {
        projectId: requiredProject(body),
        confirmationId: requiredConfirmationId(body),
        expectedRevision: requiredExpectedRevision(body),
        requestId: optionalRequestId(c),
        ...(reason === undefined ? {} : { reason }),
      });
    });
  });

  api.post('/teambition/admin/change/audit', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.changeAudit(callerFrom(c, body), {
        ...(body.request_id === undefined
          ? {}
          : { requestId: optionalId(body, 'request_id') }),
      }),
    );
  });

  api.post('/teambition/admin/change/confirmations', auth, async (c) => {
    const body = await readBody(c);
    return run(c, deps, async () =>
      deps.teambition!.collaboration.changeConfirmationRecords(callerFrom(c, body), {
        ...(body.confirmation_id === undefined
          ? {}
          : { confirmationId: optionalId(body, 'confirmation_id') }),
        ...(body.request_id === undefined
          ? {}
          : { requestId: optionalId(body, 'request_id') }),
      }),
    );
  });
}

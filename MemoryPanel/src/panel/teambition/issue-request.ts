import { createHash } from 'node:crypto';
import {
  PanelTeambitionError,
  TEAMBITION_ISSUE_OPERATIONS,
  type TeambitionAcceptanceItem,
  type TeambitionIssueOperation,
  type TeambitionIssueStage,
} from './contracts.js';

const TASK_ID = /^task-tb-[0-9a-f]{32}$/;
const STAGES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
const KINDS = new Set(['spec', 'enhancement', 'bug']);
const TRIAGES = new Set([
  'needs-triage',
  'needs-info',
  'ready-for-agent',
  'ready-for-human',
  'wontfix',
]);
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TEXT = 100_000;
const MAX_RELEASE_REASON = 500;
const CLOSED_STAGES = new Set(['done', 'cancelled']);
const LIST_FILTERS = ['query', 'state', 'stage', 'triage', 'label', 'parent_id', 'ready'];

export interface TeambitionImageInput {
  name: string;
  dataBase64: string;
  sha256: string;
  size: number;
  /** MIME type derived from the bytes, else the file extension. Sent as the upload `fileType`. */
  mimeType: string;
}

/** Filters of `operation=list`, mirroring the native issue list parameters. */
export interface TeambitionIssueListFilter {
  query?: string;
  state?: 'open' | 'closed' | 'all';
  stage?: TeambitionIssueStage;
  triage?: string;
  label?: string;
  parentId?: string;
  ready?: boolean;
}

export interface TeambitionIssueRequest {
  operation: TeambitionIssueOperation;
  agentId: string;
  taskId?: string;
  projectId?: string;
  externalId?: string;
  updated?: string;
  requestId?: string;
  expectedRevision?: number;
  /** Required when an owner or administrator ends another agent's claim. */
  reason?: string;
  title?: string;
  description?: string;
  body?: string;
  issue?: {
    kind?: 'spec' | 'enhancement' | 'bug';
    triage?: string;
    stage?: TeambitionIssueStage;
    /** A TB taskflow status named for this one write. Checked against the mapping and the operator's options. */
    status_id?: string;
    labels?: string[];
    assignee_agent_id?: string | null;
    milestone?: string;
    acceptance?: TeambitionAcceptanceItem[];
    blocked_by?: string[];
    evidence?: string;
    parent_id?: string | null;
  };
  images?: TeambitionImageInput[];
  descriptionParts?: Array<{ text?: string; image?: number; alt?: string }>;
  pageSize?: number;
  pageToken?: string;
  all?: boolean;
  sessionId?: string;
  listFilter?: TeambitionIssueListFilter;
}

type Body = Record<string, unknown>;

export function parseTeambitionIssueRequest(raw: unknown): TeambitionIssueRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PanelTeambitionError('INVALID_REQUEST_BODY', 400);
  }
  const body = raw as Body;
  const operation = readOperation(body);
  if (operation !== 'release' && body.reason !== undefined) {
    throw new PanelTeambitionError('INVALID_REASON', 400);
  }
  const teambition = readTeambition(body);
  const agentId = requiredId(body, 'agent_id');
  const taskId = optionalId(body, 'task_id');
  const externalId = teambition.externalId ?? optionalId(body, 'external_id');
  const projectId = teambition.projectId ?? optionalId(body, 'project_id');
  const updated = teambition.updated ?? optionalId(body, 'updated');

  const request: TeambitionIssueRequest = {
    operation,
    agentId,
    ...(taskId ? { taskId } : {}),
    ...(externalId ? { externalId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(updated ? { updated } : {}),
  };

  if (operation === 'list') {
    if (!projectId) throw new PanelTeambitionError('MISSING_PROJECT_ID', 400);
    const pageSize = readPageSize(body);
    const pageToken = readPageToken(body);
    if (body.offset !== undefined && body.offset !== 0) {
      throw new PanelTeambitionError('TB_OFFSET_UNSUPPORTED', 400);
    }
    if (body.all !== undefined && typeof body.all !== 'boolean') {
      throw new PanelTeambitionError('INVALID_ALL', 400);
    }
    rejectExpectedRevision(body);
    return {
      ...request,
      pageSize,
      ...(pageToken ? { pageToken } : {}),
      all: body.all === true,
      listFilter: readListFilter(body),
    };
  }

  if (operation === 'create') {
    if (!projectId) throw new PanelTeambitionError('MISSING_PROJECT_ID', 400);
    rejectExpectedRevision(body);
  } else if (!taskId && !externalId) {
    throw new PanelTeambitionError('MISSING_TASK_ID', 400);
  }
  if (operation !== 'get') {
    request.requestId = requiredRequestId(body);
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision !== undefined) request.expectedRevision = expectedRevision;
  } else {
    rejectExpectedRevision(body);
  }
  rejectListFilters(body, operation);

  if (operation === 'get') {
    rejectMutations(body, operation);
    return request;
  }

  if (operation === 'claim' || operation === 'release') {
    rejectFields(body, operation, [
      'title',
      'description',
      'body',
      'issue',
      'images',
      'description_parts',
    ]);
    if (operation === 'release' && body.reason !== undefined) {
      request.reason = readReleaseReason(body.reason);
    }
    return request;
  }
  if (operation === 'comment') {
    const text = body.body;
    if (typeof text !== 'string' || !text.trim()) {
      throw new PanelTeambitionError('MISSING_BODY', 400);
    }
    if (text.length > MAX_TEXT) throw new PanelTeambitionError('INVALID_BODY', 400);
    rejectFields(body, operation, ['title', 'description', 'issue', 'description_parts']);
    return {
      ...request,
      body: text,
      // Images of a comment travel as attachments of that very comment.
      // Only images named by this request are ever uploaded.
      ...(body.images === undefined ? {} : { images: readImages(body.images) }),
    };
  }

  if (operation === 'create' || operation === 'update') {
    return parseCreateUpdate(body, request);
  }

  if (operation === 'prepare') {
    return parsePrepare(body, request);
  }

  if (operation === 'dependency') {
    return parseDependency(body, request);
  }

  return parseComplete(body, request);
}

function readOperation(body: Body): TeambitionIssueOperation {
  const value = body.operation;
  if (typeof value !== 'string' || !(TEAMBITION_ISSUE_OPERATIONS as readonly string[]).includes(value)) {
    throw new PanelTeambitionError('TB_OPERATION_UNSUPPORTED', 400);
  }
  return value as TeambitionIssueOperation;
}

function readTeambition(body: Body): {
  projectId?: string;
  externalId?: string;
  updated?: string;
} {
  const value = body.teambition;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PanelTeambitionError('INVALID_TEAMBITION', 400);
  }
  const scope = value as Body;
  for (const key of Object.keys(scope)) {
    if (!['project_id', 'external_id', 'updated'].includes(key)) {
      throw new PanelTeambitionError('INVALID_TEAMBITION', 400);
    }
  }
  return {
    ...(scope.project_id === undefined ? {} : { projectId: requiredId(scope, 'project_id') }),
    ...(scope.external_id === undefined ? {} : { externalId: requiredId(scope, 'external_id') }),
    ...(scope.updated === undefined ? {} : { updated: requiredId(scope, 'updated') }),
  };
}

function readPageSize(body: Body): number {
  const raw = body.page_size ?? body.limit;
  if (raw === undefined) return 20;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 100) {
    throw new PanelTeambitionError('INVALID_PAGE_SIZE', 400);
  }
  return raw;
}

function readPageToken(body: Body): string | undefined {
  const raw = body.page_token;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > 2000) {
    throw new PanelTeambitionError('INVALID_PAGE_TOKEN', 400);
  }
  return raw;
}

function readExpectedRevision(body: Body): number | undefined {
  const raw = body.expected_revision;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new PanelTeambitionError('INVALID_EXPECTED_REVISION', 400);
  }
  return raw;
}

/** A release reason is an audit note. It is kept verbatim apart from surrounding whitespace. */
function readReleaseReason(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PanelTeambitionError('INVALID_REASON', 400);
  }
  const reason = value.trim();
  if (!reason || reason.length > MAX_RELEASE_REASON) {
    throw new PanelTeambitionError('INVALID_REASON', 400);
  }
  return reason;
}

function parseCreateUpdate(body: Body, request: TeambitionIssueRequest): TeambitionIssueRequest {
  // The Teambition schedule is read-only here. It is returned by `get` and
  // never modified, so a caller cannot be left believing it was changed.
  for (const field of ['start_date', 'due_date']) {
    if (body[field] !== undefined) {
      throw new PanelTeambitionError('TB_SCHEDULE_READ_ONLY', 400, 'request_failed', { field });
    }
  }
  const issue = readIssue(body, request.operation);
  if (request.operation === 'create') {
    const title = body.title;
    if (typeof title !== 'string' || !title.trim()) {
      throw new PanelTeambitionError('MISSING_TITLE', 400);
    }
    if (title.length > 500) throw new PanelTeambitionError('INVALID_TITLE', 400);
    request.title = title;
  } else {
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 500) {
        throw new PanelTeambitionError('INVALID_TITLE', 400);
      }
      request.title = body.title;
    }
    if (
      request.title === undefined &&
      body.description === undefined &&
      !issue &&
      body.images === undefined
    ) {
      throw new PanelTeambitionError('NO_TASK_CHANGES', 400);
    }
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > MAX_TEXT) {
      throw new PanelTeambitionError('INVALID_DESCRIPTION', 400);
    }
    request.description = body.description;
  }
  if (issue) request.issue = issue;
  if (body.images !== undefined) {
    if (request.operation !== 'create' && request.operation !== 'update') {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    request.images = readImages(body.images);
  }
  if (body.description_parts !== undefined) {
    if (!request.images) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    request.descriptionParts = readDescriptionParts(body.description_parts, request.images.length);
  }
  return request;
}

function parsePrepare(body: Body, request: TeambitionIssueRequest): TeambitionIssueRequest {
  rejectFields(body, 'prepare', ['title', 'description', 'body', 'images', 'description_parts']);
  const issue = readIssue(body, 'prepare');
  if (!issue || !issue.kind || !issue.triage || !issue.stage || !issue.acceptance) {
    throw new PanelTeambitionError('INVALID_WORK_ITEM', 400);
  }
  if (issue.assignee_agent_id !== undefined) {
    throw new PanelTeambitionError('TB_CLAIM_REQUIRES_OPERATION', 400, 'request_failed', {
      field: 'assignee_agent_id',
    });
  }
  if (CLOSED_STAGES.has(issue.stage)) {
    throw new PanelTeambitionError('TB_STAGE_REQUIRES_OPERATION', 400, 'request_failed', {
      field: 'stage',
      stage: issue.stage,
    });
  }
  return { ...request, issue };
}

function parseComplete(body: Body, request: TeambitionIssueRequest): TeambitionIssueRequest {
  rejectFields(body, 'complete', [
    'title',
    'description',
    'body',
    'images',
    'description_parts',
  ]);
  const issue = readIssue(body, 'complete');
  if (!issue || !issue.acceptance || issue.evidence === undefined) {
    throw new PanelTeambitionError('INVALID_ACCEPTANCE', 400);
  }
  if (!issue.acceptance.length) {
    throw new PanelTeambitionError('TB_ACCEPTANCE_MISSING', 409);
  }
  return { ...request, issue };
}

function parseDependency(body: Body, request: TeambitionIssueRequest): TeambitionIssueRequest {
  rejectFields(body, 'dependency', [
    'title',
    'description',
    'body',
    'images',
    'description_parts',
  ]);
  if (request.updated === undefined) {
    throw new PanelTeambitionError('TB_REMOTE_VERSION_REQUIRED', 400);
  }
  const issue = readIssue(body, 'dependency');
  if (!issue?.blocked_by?.length) {
    throw new PanelTeambitionError('MISSING_BLOCKED_BY', 400);
  }
  return { ...request, issue };
}

function readIssue(
  body: Body,
  operation: TeambitionIssueOperation,
): TeambitionIssueRequest['issue'] | undefined {
  const raw = body.issue;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PanelTeambitionError('INVALID_ISSUE', 400);
  }
  const issue = raw as Body;
  const allowed: Record<TeambitionIssueOperation, string[]> = {
    list: [],
    get: [],
    prepare: [
      'kind',
      'triage',
      'stage',
      'labels',
      'assignee_agent_id',
      'milestone',
      'acceptance',
      'blocked_by',
    ],
    create: ['stage', 'status_id', 'parent_id'],
    update: ['stage', 'status_id', 'parent_id'],
    comment: [],
    dependency: ['blocked_by'],
    claim: [],
    release: [],
    complete: ['acceptance', 'evidence', 'status_id'],
  };
  for (const key of Object.keys(issue)) {
    if (!allowed[operation].includes(key)) {
      if (key === 'blocked_by') {
        throw new PanelTeambitionError('TB_DEPENDENCY_REQUIRES_OPERATION', 400);
      }
      if (key === 'start_date' || key === 'due_date') {
        throw new PanelTeambitionError('TB_SCHEDULE_READ_ONLY', 400, 'request_failed', {
          field: key,
        });
      }
      if (['kind', 'triage', 'labels', 'assignee_agent_id', 'milestone', 'acceptance', 'evidence'].includes(key)) {
        throw new PanelTeambitionError('TB_LOCAL_FIELD_REQUIRES_PREPARE', 400);
      }
      throw new PanelTeambitionError('INVALID_ISSUE_FIELD', 400);
    }
  }
  const result: NonNullable<TeambitionIssueRequest['issue']> = {};
  if (issue.kind !== undefined) {
    if (!KINDS.has(String(issue.kind))) {
      throw new PanelTeambitionError('INVALID_KIND', 400);
    }
    result.kind = issue.kind as 'spec' | 'enhancement' | 'bug';
  }
  if (issue.triage !== undefined) {
    if (!TRIAGES.has(String(issue.triage))) {
      throw new PanelTeambitionError('INVALID_TRIAGE', 400);
    }
    result.triage = String(issue.triage);
  }
  if (issue.stage !== undefined) {
    if (!STAGES.has(String(issue.stage))) {
      throw new PanelTeambitionError('INVALID_STAGE', 400);
    }
    result.stage = issue.stage as TeambitionIssueStage;
  }
  if (issue.status_id !== undefined) result.status_id = requiredId(issue, 'status_id');
  if (issue.labels !== undefined) {
    if (
      !Array.isArray(issue.labels) ||
      issue.labels.length > 30 ||
      issue.labels.some((label) => typeof label !== 'string' || !label || label.length > 60)
    ) {
      throw new PanelTeambitionError('INVALID_LABELS', 400);
    }
    result.labels = issue.labels as string[];
  }
  if (issue.assignee_agent_id !== undefined) {
    if (issue.assignee_agent_id !== null) result.assignee_agent_id = requiredId(issue, 'assignee_agent_id');
    else result.assignee_agent_id = null;
  }
  if (issue.milestone !== undefined) {
    if (typeof issue.milestone !== 'string' || issue.milestone.length > 120) {
      throw new PanelTeambitionError('INVALID_MILESTONE', 400);
    }
    result.milestone = issue.milestone;
  }
  if (issue.acceptance !== undefined) {
    if (!Array.isArray(issue.acceptance) || issue.acceptance.length > 100) {
      throw new PanelTeambitionError('INVALID_ACCEPTANCE', 400);
    }
    result.acceptance = issue.acceptance.map((item) => {
      const text = (item as Body).text;
      const done = (item as Body).done;
      if (
        !item ||
        typeof item !== 'object' ||
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > 2000 ||
        typeof done !== 'boolean'
      ) {
        throw new PanelTeambitionError('INVALID_ACCEPTANCE', 400);
      }
      return { text, done };
    });
  }
  if (issue.blocked_by !== undefined) {
    if (
      !Array.isArray(issue.blocked_by) ||
      issue.blocked_by.length > 100 ||
      issue.blocked_by.some((id) => typeof id !== 'string' || !TASK_ID.test(id))
    ) {
      throw new PanelTeambitionError('INVALID_BLOCKED_BY', 400);
    }
    result.blocked_by = issue.blocked_by as string[];
  }
  if (issue.evidence !== undefined) {
    if (typeof issue.evidence !== 'string' || issue.evidence.length > 20_000) {
      throw new PanelTeambitionError('INVALID_EVIDENCE', 400);
    }
    result.evidence = issue.evidence;
  }
  if (issue.parent_id !== undefined) {
    if (issue.parent_id !== null && (typeof issue.parent_id !== 'string' || !TASK_ID.test(issue.parent_id))) {
      throw new PanelTeambitionError('INVALID_PARENT_ID', 400);
    }
    result.parent_id = issue.parent_id as string | null;
  }
  return Object.keys(result).length ? result : undefined;
}

function readImages(raw: unknown): TeambitionImageInput[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_IMAGES) {
    throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
  }
  let total = 0;
  return raw.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    const image = item as Body;
    const name = image.name;
    const data = image.data_base64;
    if (
      typeof name !== 'string' ||
      !name ||
      name.length > 255 ||
      /[\u0000-\u001f/\\]/.test(name) ||
      typeof data !== 'string'
    ) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(data, 'base64');
    } catch {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    if (!bytes.length || bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_IMAGE_BYTES) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    return {
      name,
      dataBase64: data,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.byteLength,
      mimeType: imageMimeType(name, bytes),
    };
  });
}

/** Image type from the leading bytes, falling back to the extension. */
function imageMimeType(name: string, bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('latin1');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const extension = name.toLowerCase().split('.').pop();
  switch (extension) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function readDescriptionParts(
  raw: unknown,
  imageCount: number,
): Array<{ text?: string; image?: number; alt?: string }> {
  if (!Array.isArray(raw) || raw.length < 1) {
    throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
  }
  const used = new Set<number>();
  const parts = raw.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    const part = item as Body;
    if (Object.keys(part).length === 1 && typeof part.text === 'string') {
      if (part.text.length > MAX_TEXT) {
        throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
      }
      return { text: part.text };
    }
    const keys = Object.keys(part).sort();
    const alt = part.alt;
    if (
      !(keys.join(',') === 'image' || keys.join(',') === 'alt,image') ||
      typeof part.image !== 'number' ||
      !Number.isInteger(part.image) ||
      part.image < 1 ||
      part.image > imageCount ||
      (alt !== undefined && (typeof alt !== 'string' || alt.length > 500))
    ) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
    used.add(part.image);
    return { image: part.image, ...(alt === undefined ? {} : { alt }) };
  });
  for (let index = 1; index <= imageCount; index += 1) {
    if (!used.has(index)) {
      throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
    }
  }
  return parts;
}

function rejectMutations(body: Body, operation: TeambitionIssueOperation): void {
  rejectFields(body, operation, [
    'title',
    'description',
    'body',
    'issue',
    'images',
    'description_parts',
  ]);
}

function rejectFields(body: Body, operation: TeambitionIssueOperation, fields: string[]): void {
  for (const field of fields) {
    if (body[field] !== undefined) {
      if (field === 'images' || field === 'description_parts') {
        throw new PanelTeambitionError('TB_IMAGES_UNSUPPORTED', 400);
      }
      if (field === 'issue') {
        throw new PanelTeambitionError(
          operation === 'update' ? 'TB_LOCAL_FIELD_REQUIRES_PREPARE' : 'INVALID_ISSUE_FIELD',
          400,
        );
      }
      throw new PanelTeambitionError(`INVALID_${field.toUpperCase()}`, 400);
    }
  }
}

function rejectExpectedRevision(body: Body): void {
  if (body.expected_revision !== undefined) {
    throw new PanelTeambitionError('TB_EXPECTED_REVISION_UNSUPPORTED', 400);
  }
}

function rejectListFilters(body: Body, operation: TeambitionIssueOperation): void {
  for (const field of LIST_FILTERS) {
    if (body[field] !== undefined) {
      throw new PanelTeambitionError('TB_LIST_FILTER_UNSUPPORTED', 400, 'request_failed', {
        operation,
        field,
      });
    }
  }
}

function readListFilter(body: Body): TeambitionIssueListFilter {
  const filter: TeambitionIssueListFilter = {};
  if (body.query !== undefined) {
    if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 200) {
      throw new PanelTeambitionError('INVALID_QUERY', 400);
    }
    filter.query = body.query;
  }
  if (body.state !== undefined) {
    if (!['open', 'closed', 'all'].includes(String(body.state))) {
      throw new PanelTeambitionError('INVALID_STATE', 400);
    }
    filter.state = body.state as TeambitionIssueListFilter['state'];
  }
  if (body.stage !== undefined) {
    if (!STAGES.has(String(body.stage))) throw new PanelTeambitionError('INVALID_STAGE', 400);
    filter.stage = body.stage as TeambitionIssueStage;
  }
  if (body.triage !== undefined) {
    if (!TRIAGES.has(String(body.triage))) throw new PanelTeambitionError('INVALID_TRIAGE', 400);
    filter.triage = String(body.triage);
  }
  if (body.label !== undefined) {
    if (typeof body.label !== 'string' || !body.label || body.label.length > 60) {
      throw new PanelTeambitionError('INVALID_LABEL', 400);
    }
    filter.label = body.label;
  }
  if (body.parent_id !== undefined) {
    if (typeof body.parent_id !== 'string' || !TASK_ID.test(body.parent_id)) {
      throw new PanelTeambitionError('INVALID_PARENT_ID', 400);
    }
    filter.parentId = body.parent_id;
  }
  if (body.ready !== undefined) {
    if (typeof body.ready !== 'boolean') throw new PanelTeambitionError('INVALID_READY', 400);
    filter.ready = body.ready;
  }
  return filter;
}

function requiredRequestId(body: Body): string {
  const value = body.request_id;
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError('TB_REQUEST_ID_REQUIRED', 400);
  }
  return value;
}

function requiredId(body: Body, key: string): string {
  const value = optionalId(body, key);
  if (!value) throw new PanelTeambitionError(`MISSING_${key.toUpperCase()}`, 400);
  return value;
}

function optionalId(body: Body, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 200 || /\s/.test(value)) {
    throw new PanelTeambitionError(`INVALID_${key.toUpperCase()}`, 400);
  }
  return value;
}

/**
 * Teambition comment content helpers.
 *
 * `teambition.task.activity` returns a comment's `content` as a JSON string:
 * {"attachments":[],"comment":"正文\n\nmemhub:op:0123456789abcdef",
 *  "isOnlyNotifyMentions":false,"files":["24位小写十六进制文件id"]}
 *
 * The live feed lists comment files as bare ids. Their names and sizes come
 * from `teambition.task.file-query` for that one comment (see
 * `OfficialTeambitionWriteService.readCommentFiles`). An envelope that already
 * carries file objects is still accepted.
 *
 * The raw string is what Memhub reconciles against (its marker is embedded in
 * `comment`), so callers keep it verbatim. These helpers only derive what
 * people read and which files a comment carries. JSON-looking text without the
 * official shape is user content and is returned unchanged.
 */

export interface TeambitionCommentFile {
  /** Official `fileId`, the stable identity used for read-back checks. */
  id: string;
  name: string;
  size?: number;
  mimeType?: string;
}

export interface TeambitionOfficialCommentContent {
  comment: string;
  /** Files whose metadata the envelope already carries. */
  files: TeambitionCommentFile[];
  /** Official file ids listed without metadata, to be read back one comment at a time. */
  fileIds?: string[];
}

/**
 * The last line Memhub appends to its own comments: exactly the two line
 * breaks it writes as a separator, then `memhub:op:` plus 16 lowercase hex
 * characters and nothing else on that line. Text on the same line as other
 * content is user text, and line breaks before the separator belong to the
 * user's text, so both stay.
 */
const MEMHUB_MARKER_TAIL = /(?:\r?\n){2}memhub:op:[0-9a-f]{16}[ \t]*(?:\r?\n)*$/;
const OFFICIAL_FILE_ID = /^[0-9a-f]{24}$/;

/** Whether a value has the shape of an official Teambition file id. */
export function isTeambitionFileId(value: unknown): value is string {
  return typeof value === 'string' && OFFICIAL_FILE_ID.test(value);
}

/** Parse the official comment envelope, or return null when `raw` is plain user text. */
export function parseTeambitionCommentContent(
  raw: string,
): TeambitionOfficialCommentContent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.comment !== 'string') return null;
  if (!Array.isArray(parsed.attachments) || !Array.isArray(parsed.files)) return null;
  const { files, fileIds } = readCommentFiles(parsed.files);
  return { comment: parsed.comment, files, ...(fileIds.length ? { fileIds } : {}) };
}

/**
 * Remove only Memhub's trailing marker line together with the separator it
 * added; every other character, including trailing line breaks of the user's
 * text, stays.
 */
export function stripMemhubMarker(text: string): string {
  return text.replace(MEMHUB_MARKER_TAIL, '');
}

/**
 * Text to show for a comment. Official envelopes contribute their `comment`
 * field; plain text is used as is. Either way the trailing Memhub marker is
 * hidden, because it is a reconciliation token rather than content.
 */
export function displayCommentText(raw: string): string {
  const official = parseTeambitionCommentContent(raw);
  return stripMemhubMarker(official ? official.comment : raw);
}

function readCommentFiles(files: unknown[]): {
  files: TeambitionCommentFile[];
  fileIds: string[];
} {
  const result: TeambitionCommentFile[] = [];
  const fileIds: string[] = [];
  for (const item of files) {
    if (typeof item === 'string') {
      // The live feed names a comment file by its id only.
      if (isTeambitionFileId(item) && !fileIds.includes(item)) fileIds.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const id = item.fileId;
    // Without a fileId there is no reliable identity for a read-back check.
    if (typeof id !== 'string' || !id) continue;
    const name = firstNonEmptyString(item.fileName, item.name) ?? 'attachment';
    const size = item.fileSize ?? item.size;
    const fileSize =
      typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined;
    const mimeType = item.mimeType ?? item.contentType;
    result.push({
      id,
      name,
      ...(fileSize === undefined ? {} : { size: fileSize }),
      ...(typeof mimeType === 'string' && mimeType.trim()
        ? { mimeType: mimeType.trim().toLowerCase() }
        : {}),
    });
  }
  return { files: result, fileIds };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

export const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2MB，避免大文件冻结

export type DocKind = 'docx' | 'pptx' | 'xlsx' | 'doc' | 'ppt' | 'xls' | 'markdown' | 'text' | null;

const EXT_MAP: Record<string, DocKind> = {
  docx: 'docx',
  pptx: 'pptx',
  xlsx: 'xlsx',
  doc: 'doc',
  ppt: 'ppt',
  xls: 'xls',
  md: 'markdown',
  markdown: 'markdown',
  txt: 'text',
};

export function detectKind(name: string): DocKind {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MAP[ext] ?? null;
}

export function canPreviewDocument(name: string): boolean {
  return detectKind(name) !== null;
}

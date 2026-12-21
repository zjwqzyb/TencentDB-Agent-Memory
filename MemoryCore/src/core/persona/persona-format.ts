/** L3 metadata is part of the stored file, independent of generated navigation. */
const START = "<!--MEMHUB-METADATA\n";
const END = "\nMEMHUB-METADATA-->";

export function parsePersonaDocument(raw: string): {
  content: string;
  metadata: Record<string, unknown>;
} {
  if (!raw.startsWith(START)) return { content: raw, metadata: {} };
  const end = raw.indexOf(END, START.length);
  if (end < 0) return { content: raw, metadata: {} };
  const content = raw.slice(end + END.length).trimStart();
  try {
    const metadata: unknown = JSON.parse(raw.slice(START.length, end));
    return {
      content,
      metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata)
        ? metadata as Record<string, unknown> : {},
    };
  } catch {
    return { content, metadata: {} };
  }
}

export function formatPersonaDocument(content: string, metadata: Record<string, unknown>): string {
  return `${START}${JSON.stringify(metadata)}${END}\n\n${content}`;
}

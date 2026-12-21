const ACCEPTANCE_HEADING =
  /^(?:验收(?:标准|清单|条件|要求|项)?|acceptance(?:\s+(?:criteria|checklist|requirements?|conditions?|items?))?)$/i;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/;
const CHECKBOX_ITEM = /^ {0,3}[-+*][ \t]+\[([ xX])\](?:[ \t]|$)/;
const FENCE_OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function normalizedHeading(value: string): string {
  const withoutClosingHashes = value.replace(/[ \t]+#+[ \t]*$/, '').trim();
  const withoutNumbering = withoutClosingHashes.replace(/^\d+(?:\.\d+)*[.、)]?[ \t]+/, '');
  const emphasized = withoutNumbering.match(/^(?:\*\*|__)(.*)(?:\*\*|__)$/);
  return (emphasized?.[1] ?? withoutNumbering)
    .replace(/[：:][ \t]*$/, '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tbCriteriaProgress(markdown: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  let acceptanceLevel: number | null = null;
  let fence: { marker: '`' | '~'; length: number } | null = null;

  for (const line of markdown.split(/\r\n?|\n/)) {
    if (fence) {
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closing?.[1]?.[0] === fence.marker && closing[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }

    const opening = line.match(FENCE_OPENING);
    if (opening?.[1]) {
      fence = { marker: opening[1][0] as '`' | '~', length: opening[1].length };
      continue;
    }

    const heading = line.match(ATX_HEADING);
    if (heading?.[1] && heading[2] !== undefined) {
      const level = heading[1].length;
      if (ACCEPTANCE_HEADING.test(normalizedHeading(heading[2]))) {
        acceptanceLevel = level;
      } else if (acceptanceLevel !== null && level <= acceptanceLevel) {
        acceptanceLevel = null;
      }
      continue;
    }

    if (acceptanceLevel === null) continue;
    const checkbox = line.match(CHECKBOX_ITEM);
    if (!checkbox?.[1]) continue;
    total += 1;
    if (checkbox[1].toLowerCase() === 'x') done += 1;
  }

  return { done, total };
}

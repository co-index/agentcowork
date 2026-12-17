/**
 * First non-empty line of markdown without a leading heading, list or quote marker and without
 * bold markers, capped for list views. A marker only counts when followed by a space, so
 * "3.6 上线" and "#123 修复" keep their numbers.
 */
export function firstLine(text: string, max = 200): string {
  const line =
    text
      .split('\n')
      .map((l) =>
        l
          .replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)/, '')
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .trim(),
      )
      .find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

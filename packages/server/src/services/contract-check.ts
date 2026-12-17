import { parseAllDocuments } from 'yaml';

interface Block {
  lang: string;
  body: string;
}

/** Fenced code blocks of a markdown text, with the first word of the info string as language. */
function fencedBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let open: { fence: string; lang: string; lines: string[] } | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (!open) {
      const start = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
      if (start) open = { fence: start[1]!, lang: (start[2] ?? '').toLowerCase(), lines: [] };
      continue;
    }
    const end = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (end && end[1]![0] === open.fence[0] && end[1]!.length >= open.fence.length) {
      blocks.push({ lang: open.lang, body: open.lines.join('\n') });
      open = undefined;
    } else {
      open.lines.push(line);
    }
  }
  // An unclosed fence still runs to the end of the text, as markdown renderers read it.
  if (open) blocks.push({ lang: open.lang, body: open.lines.join('\n') });
  return blocks;
}

const YAML_LANGS = new Set(['yaml', 'yml', 'openapi']);

/** "line 3" for a JSON.parse error that names a position; empty otherwise. */
function jsonPlace(body: string, message: string): string {
  const pos = /position (\d+)/.exec(message)?.[1];
  if (pos === undefined) return '';
  const line = body.slice(0, Number(pos)).split('\n').length;
  return ` (line ${line})`;
}

function yamlError(body: string): string | undefined {
  try {
    for (const doc of parseAllDocuments(body)) {
      const err = doc.errors[0];
      if (err) {
        const line = err.linePos?.[0]?.line;
        const message = (err.message.split('\n')[0] ?? err.message).replace(/:\s*$/, '');
        // The yaml package usually says "at line N, column M" itself.
        return line && !/\bline \d+/.test(message) ? `${message} (line ${line})` : message;
      }
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

/**
 * Warnings about the machine-readable part of the board section "contract" (design 8.8): no code
 * block at all, a json block that does not parse, a yaml / yml / openapi block that does not
 * parse. Other languages (e.g. ts) are not checked. Never throws; the caller only reports.
 */
export function checkContractBlocks(markdown: string): string[] {
  const blocks = fencedBlocks(markdown);
  if (blocks.length === 0) {
    return [
      'The contract has no fenced code block. Agree on a machine-readable format (OpenAPI as YAML or ' +
        'JSON, or TypeScript types) so every side can check its code against it item by item.',
    ];
  }
  const warnings: string[] = [];
  blocks.forEach((block, i) => {
    const where = `Code block ${i + 1} (${block.lang})`;
    if (block.lang === 'json') {
      try {
        JSON.parse(block.body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`${where} is not valid JSON: ${message}${jsonPlace(block.body, message)}`);
      }
    } else if (YAML_LANGS.has(block.lang)) {
      const error = yamlError(block.body);
      if (error) warnings.push(`${where} is not valid YAML: ${error}`);
    }
  });
  return warnings;
}

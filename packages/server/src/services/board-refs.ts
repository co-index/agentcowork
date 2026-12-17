/** A board section citing another section at an outdated version (design 6.2). */
export interface StaleRef {
  section: string;
  cites: string;
  cited_version: number;
  current_version: number;
}

interface SectionLike {
  key: string;
  content: string;
  version: number;
}

/** Keys that are also ordinary words: only a backticked mention (`summary` v2) is a citation. */
const WORD_KEYS = new Set(['summary', 'requirement', 'topic', 'decisions', 'todos']);

/** Other names a board uses for a section. */
const ALIASES: Record<string, string[]> = { contract: ['契约', '接口契约'] };

/** A line describing a version change ("contract v3 → v5", "since v4") is history, not a citation. */
const HISTORY_LINE = /→|->|⇒|=>|\b(?:from|to|since|until)\s+v\d|从\s*v\d|到\s*v\d|升到|改到/i;

/**
 * Finds citations of another board section at a version older than its current one (design
 * 6.2): `contract` v4, contract v4, **contract** v4, contract (v4), 契约 v4. Skips fenced code,
 * history lines and a section citing its own versions (a changelog).
 */
export function staleRefs(sections: SectionLike[], only?: string[]): StaleRef[] {
  const versions = new Map(sections.map((s) => [s.key, s.version]));
  const patterns = [...versions.keys()].map((key) => {
    const names = [key, ...(ALIASES[key] ?? [])].map(escape).join('|');
    const name = WORD_KEYS.has(key) ? `\`(?:${names})\`` : `\`?(?:${names})\`?`;
    const version = String.raw`(?:\s*[（(]\s*[vV](\d+)\s*[)）]|\s*[vV](\d+)(?![\w.])(?!\s*API))`;
    return [key, new RegExp(String.raw`(?<![\w.\-])\*{0,2}${name}\*{0,2}${version}`, 'g')] as const;
  });
  const out: StaleRef[] = [];
  for (const section of sections) {
    if (only && !only.includes(section.key)) continue;
    const lines = section.content
      .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '')
      .split('\n')
      .filter((line) => !HISTORY_LINE.test(line));
    const text = lines.join('\n');
    const seen = new Set<string>();
    for (const [key, pattern] of patterns) {
      if (key === section.key) continue;
      const current = versions.get(key)!;
      for (const match of text.matchAll(pattern)) {
        const cited = Number(match[1] ?? match[2]);
        if (cited >= current || seen.has(`${key}@${cited}`)) continue;
        seen.add(`${key}@${cited}`);
        out.push({
          section: section.key,
          cites: key,
          cited_version: cited,
          current_version: current,
        });
      }
    }
  }
  return out;
}

export function describeStaleRef(r: StaleRef): string {
  return `${r.section} cites ${r.cites} v${r.cited_version} (now v${r.current_version})`;
}

/** Stages where the board must be consistent: from finalize (feature) or verify (bug) on. */
export function isClosingStage(stage: string): boolean {
  return ['finalize', 'integrate', 'verify', 'done'].includes(stage);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

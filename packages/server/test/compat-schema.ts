/**
 * Recursive shape of a tool's input JSON Schema, for the compat baseline (design 9.3): for every
 * property path its type(s), whether its parent requires it, and its enum values. Paths use `a.b`
 * for nested objects and `a[]` / `a[].b` for array items.
 */

export interface PathShape {
  /** JSON Schema types the path accepts, sorted; empty when the schema does not say. */
  type: string[];
  /** True when the parent object lists the key under `required`. */
  required: boolean;
  /** Allowed values, sorted; absent when the path takes any value of its type. */
  enum?: string[];
}
export type SchemaShape = Record<string, PathShape>;

type Json = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Json>;
  required?: string[];
  items?: Json;
  anyOf?: Json[];
  oneOf?: Json[];
  allOf?: Json[];
};

const branches = (s: Json): Json[] => [...(s.anyOf ?? []), ...(s.oneOf ?? [])];

function typesOf(s: Json): string[] {
  const own = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  return [...new Set([...own, ...branches(s).flatMap(typesOf)])].sort();
}

/** Enum values, or undefined when some alternative accepts values outside an enum. */
function enumOf(s: Json): string[] | undefined {
  if (s.enum) return s.enum.map(String).sort();
  if (s.const !== undefined) return [String(s.const)];
  const alts = branches(s).filter((b) => !(b.type === 'null' && !b.enum));
  if (!alts.length) return undefined;
  const sets = alts.map(enumOf);
  if (sets.some((e) => e === undefined)) return undefined;
  return [...new Set(sets.flatMap((e) => e!))].sort();
}

function children(s: Json): [string, Json, boolean][] {
  const out: [string, Json, boolean][] = [];
  for (const part of [s, ...branches(s), ...(s.allOf ?? [])]) {
    for (const [key, child] of Object.entries(part.properties ?? {})) {
      out.push([key, child, (part.required ?? []).includes(key)]);
    }
  }
  return out;
}

function walk(s: Json, path: string, out: SchemaShape): void {
  for (const [key, child, required] of children(s)) {
    const p = path ? `${path}.${key}` : key;
    const e = enumOf(child);
    out[p] = { type: typesOf(child), required, ...(e ? { enum: e } : {}) };
    walk(child, p, out);
  }
  const items = s.items ?? branches(s).find((b) => b.items)?.items;
  if (items && path) {
    const p = `${path}[]`;
    const e = enumOf(items);
    out[p] = { type: typesOf(items), required: false, ...(e ? { enum: e } : {}) };
    walk(items, p, out);
  }
}

export function schemaShape(inputSchema: unknown): SchemaShape {
  const out: SchemaShape = {};
  walk(inputSchema as Json, '', out);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Why the current shapes no longer cover the baseline's; additions are fine. */
export function schemaBreaks(
  baseline: Record<string, SchemaShape>,
  current: Record<string, SchemaShape>,
): string[] {
  const breaks: string[] = [];
  for (const [tool, paths] of Object.entries(baseline)) {
    const now = current[tool];
    if (!now) {
      breaks.push(`tool ${tool} is gone`);
      continue;
    }
    for (const [path, old] of Object.entries(paths)) {
      const cur = now[path];
      if (!cur) {
        breaks.push(`${tool}: ${path} was removed`);
        continue;
      }
      if (!old.required && cur.required) breaks.push(`${tool}: ${path} became required`);
      // Accepting more types is fine; refusing one an old caller sent is not.
      const lost = old.type.filter((t) => !cur.type.includes(t));
      if (cur.type.length && lost.length) {
        breaks.push(`${tool}: ${path} no longer accepts type ${lost.join(', ')}`);
      }
      if (cur.enum) {
        const gone = old.enum ? old.enum.filter((v) => !cur.enum!.includes(v)) : ['(any value)'];
        if (gone.length) breaks.push(`${tool}: ${path} lost enum values ${gone.join(', ')}`);
      }
    }
  }
  return breaks;
}

import { describe, expect, it } from 'vitest';
import { checkContractBlocks } from '../src/services/contract-check.js';

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```';

describe('checkContractBlocks (design 8.8)', () => {
  it('asks for a machine-readable format when there is no code block', () => {
    const warnings = checkContractBlocks('POST /orders with { "id": 1 }\n\nplain prose only');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('machine-readable');
    expect(checkContractBlocks('')).toHaveLength(1);
  });

  it('accepts valid json and yaml blocks', () => {
    const md = [
      '# API',
      fence('json', '{"openapi": "3.0.0", "paths": {}}'),
      fence('yaml', 'openapi: 3.0.0\npaths:\n  /orders:\n    get: {}'),
      fence('yml', 'a: 1'),
      fence('openapi', 'openapi: 3.0.0\n---\nother: true'),
    ].join('\n\n');
    expect(checkContractBlocks(md)).toEqual([]);
  });

  it('reports an invalid json block by index and language', () => {
    const md = [fence('ts', 'type A = {'), fence('json', '{"a": 1,}')].join('\n\n');
    const warnings = checkContractBlocks(md);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Code block 2 \(json\) is not valid JSON/);
  });

  it('reports an invalid yaml block with its line', () => {
    const md = fence('yaml', 'a: 1\nb: [1, 2\nc: 3');
    const warnings = checkContractBlocks(md);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Code block 1 \(yaml\) is not valid YAML/);
    expect(warnings[0]).toMatch(/line \d+/);
  });

  it('does not check TypeScript blocks, and a ts block alone counts as machine-readable', () => {
    expect(checkContractBlocks(fence('ts', 'interface Order { id: number'))).toEqual([]);
    expect(checkContractBlocks(fence('', 'anything'))).toEqual([]);
  });

  it('reads an unclosed fence to the end of the text', () => {
    expect(checkContractBlocks('```json\n{"a": ')[0]).toContain('Code block 1 (json)');
  });
});

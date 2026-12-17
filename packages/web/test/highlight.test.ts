import { describe, expect, it } from 'vitest';
import { splitHighlight } from '../src/lib/highlight';

describe('splitHighlight', () => {
  it('flags every case-insensitive occurrence and keeps the original casing', () => {
    expect(splitHighlight('Refund API and refund flow', 'REFUND')).toEqual([
      { text: 'Refund', match: true },
      { text: ' API and ', match: false },
      { text: 'refund', match: true },
      { text: ' flow', match: false },
    ]);
  });

  it('works with Chinese text', () => {
    expect(splitHighlight('金额一律用分', '一律')).toEqual([
      { text: '金额', match: false },
      { text: '一律', match: true },
      { text: '用分', match: false },
    ]);
  });

  it('treats the query literally and returns the text when nothing matches', () => {
    expect(splitHighlight('a.b', '.')).toEqual([
      { text: 'a', match: false },
      { text: '.', match: true },
      { text: 'b', match: false },
    ]);
    expect(splitHighlight('hello', 'zz')).toEqual([{ text: 'hello', match: false }]);
    expect(splitHighlight('hello', ' ')).toEqual([{ text: 'hello', match: false }]);
  });
});

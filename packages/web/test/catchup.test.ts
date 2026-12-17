import type { MessageView } from '@agentcowork/shared';
import { describe, expect, it } from 'vitest';
import { addMessage, createCatchUp, lastSeq } from '../src/lib/catchup';
import { mergeMessages } from '../src/lib/format';

const msg = (seq: number, content = `m${seq}`) => ({ seq, content }) as unknown as MessageView;
const seqs = (ms: MessageView[]) => ms.map((m) => m.seq);

describe('catch-up after reconnect', () => {
  it('lastSeq is the highest seq, 0 when empty', () => {
    expect(lastSeq([])).toBe(0);
    expect(lastSeq([msg(2), msg(9), msg(4)])).toBe(9);
  });

  it('addMessage ignores a seq already held and keeps the same array', () => {
    const cur = [msg(1), msg(2)];
    expect(addMessage(cur, msg(2, 'dup'))).toBe(cur);
    expect(seqs(addMessage(cur, msg(3)))).toEqual([1, 2, 3]);
  });

  it('createCatchUp pages while has_more and fills the gap in order', async () => {
    const all = Array.from({ length: 10 }, (_, i) => msg(101 + i));
    const calls: number[] = [];
    const fetchPage = async (after: number) => {
      calls.push(after);
      const rest = all.filter((m) => m.seq > after);
      return { messages: rest.slice(0, 4), has_more: rest.length > 4 };
    };
    const missed: MessageView[] = [];
    const gap = createCatchUp({
      fetchPage,
      ready: Promise.resolve(),
      onMessages: (page) => missed.push(...page),
      onFailed: () => {},
      signal: new AbortController().signal,
    });
    gap.loaded(100);
    await gap.run();
    expect(calls).toEqual([100, 104, 108]);
    const merged = mergeMessages([msg(99), msg(100), msg(105)], missed);
    expect(seqs(merged)).toEqual([99, 100, ...all.map((m) => m.seq)]);
  });

  it('createCatchUp stops on an empty page', async () => {
    const gap = createCatchUp({
      fetchPage: async () => ({ messages: [], has_more: true }),
      ready: Promise.resolve(),
      onMessages: () => {},
      onFailed: () => {},
      signal: new AbortController().signal,
    });
    gap.loaded(5);
    await gap.run();
    expect(gap.cursor()).toBe(5);
  });
});

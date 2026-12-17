import { describe, expect, it } from 'vitest';
import { REDACTION_TIP, redactionCount } from '../src/components/Board';

describe('redaction markers on the board', () => {
  it('counts the markers the hub writes and nothing else', () => {
    expect(redactionCount('a [REDACTED:secret_value] b [REDACTED:phone]')).toBe(2);
    expect(redactionCount('Reset password: open the page')).toBe(0);
    expect(redactionCount('[REDACTED:]')).toBe(0);
  });

  it('asks the author to check and restore, never to paste the secret', () => {
    expect(REDACTION_TIP).toContain('原文没有保存');
    expect(REDACTION_TIP).toContain('原作者核对');
    expect(REDACTION_TIP).toContain('不要把真实密钥贴回来');
  });
});

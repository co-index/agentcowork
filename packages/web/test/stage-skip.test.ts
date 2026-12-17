import { describe, expect, it } from 'vitest';
import { skippedStages, skipStagesText } from '../src/lib/format';

const STAGES = ['briefing', 'research', 'discuss', 'propose', 'align', 'finalize', 'integrate'];

describe('jumping over stages from the Web', () => {
  it('lists the stages passed over only when moving forward more than one step', () => {
    expect(skippedStages(STAGES, 'briefing', 'research')).toEqual([]);
    expect(skippedStages(STAGES, 'integrate', 'briefing')).toEqual([]);
    expect(skippedStages(STAGES, 'briefing', 'briefing')).toEqual([]);
    expect(skippedStages(STAGES, 'unknown', 'integrate')).toEqual([]);
    expect(skippedStages(STAGES, 'research', 'align')).toEqual(['discuss', 'propose']);
  });

  it('names the skipped stages and the target in the confirmation', () => {
    const text = skipStagesText(['discuss', 'propose'], 'align');
    expect(text).toContain('「讨论」、「提方案」');
    expect(text).toContain('「对齐」');
    expect(text).toContain('不会补做');
  });
});

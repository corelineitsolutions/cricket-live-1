import { describe, expect, it } from 'vitest';
import { askFingerprint, askNeedsReview, isWeakAskAnswer } from './ai-training.service';

describe('askFingerprint / needs review', () => {
  it('normalizes punctuation so dream11 variants share a key', () => {
    const a = askFingerprint('t20 eng. vs. aus. teem. dream. 11');
    const b = askFingerprint('T20 Eng vs Aus teem dream11');
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(5);
  });

  it('flags Needs-match and empty answers as review', () => {
    expect(isWeakAskAnswer('कृपया कोई मैच खोलकर फिर पूछें — इस सवाल के लिए लाइव स्कोर चाहिए।')).toBe(true);
    expect(isWeakAskAnswer('Australia won the 2023 Men\'s ODI World Cup.')).toBe(false);
    expect(
      askNeedsReview({
        outcome: 'answered',
        toolsUsed: [],
        answer: 'Open a match and ask again so I can use the live score for this question.',
      }),
    ).toBe(true);
  });
});

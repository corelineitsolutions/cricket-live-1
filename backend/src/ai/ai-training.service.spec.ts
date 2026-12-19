import { describe, expect, it } from 'vitest';
import {
  askFingerprint,
  askNeedsReview,
  isDurableLearnableAsk,
  isWeakAskAnswer,
} from './ai-training.service';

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
    expect(isWeakAskAnswer('समझ नहीं आया — कौन सा मैच या क्या जानना है?')).toBe(true);
    expect(
      askNeedsReview({
        outcome: 'answered',
        toolsUsed: [],
        answer: 'Open a match and ask again so I can use the live score for this question.',
      }),
    ).toBe(true);
  });

  it('marks H2H / event answers as durable learnable, never live score', () => {
    expect(
      isDurableLearnableAsk({
        toolsUsed: ['get_head_to_head'],
        answer: '• कुल रिकॉर्ड (T20): 7 मैच — ADKR 4 जीत, GLG 3 जीत',
      }),
    ).toBe(true);
    expect(
      isDurableLearnableAsk({
        toolsUsed: ['get_event_results'],
        answer: 'Australia won the 2023 Men\'s ODI World Cup.',
      }),
    ).toBe(true);
    expect(
      isDurableLearnableAsk({
        toolsUsed: ['get_match', 'get_win_probability'],
        answer: 'BAN 119/4 (31 ov).',
      }),
    ).toBe(false);
    expect(
      isDurableLearnableAsk({
        toolsUsed: ['project_score'],
        answer: 'Estimated target around 222-224.',
      }),
    ).toBe(false);
    expect(isDurableLearnableAsk({ toolsUsed: [], answer: 'Australia won the 2023 Men\'s ODI World Cup.' })).toBe(true);
  });
});

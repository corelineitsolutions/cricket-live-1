import { describe, expect, it } from 'vitest';
import {
  INDIA_MENS_ANNOUNCED_FIXTURES,
  indiaMensUpcomingFromAnnounced,
  isIndiaTeamFilter,
} from './india-mens-schedule';

describe('indiaMensUpcomingFromAnnounced', () => {
  it('lists India vs SL Dec 2026 fixtures from Visakhapatnam onwards', () => {
    // 2 Dec 2026 morning IST ≈ before the series
    const now = Date.UTC(2026, 11, 2, 6, 0);
    const rows = indiaMensUpcomingFromAnnounced(now, null);
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(rows[0]).toMatchObject({
      opponent: 'Sri Lanka',
      matchType: 'ODI',
      venue: 'Visakhapatnam',
      tier: 'senior_men',
    });
    const venues = rows.filter((r) => r.opponent === 'Sri Lanka').map((r) => r.venue);
    expect(venues).toEqual(['Visakhapatnam', 'Bengaluru', 'Ahmedabad', 'Rajkot', 'Cuttack', 'Pune']);
  });

  it('can filter ODI-only and drops finished fixtures', () => {
    const afterSl = Date.UTC(2026, 11, 28, 12, 0);
    const odis = indiaMensUpcomingFromAnnounced(afterSl, 'ODI');
    expect(odis.every((r) => r.matchType === 'ODI')).toBe(true);
    expect(odis[0]?.opponent).toBe('Zimbabwe');
  });

  it('recognises India team filters', () => {
    expect(isIndiaTeamFilter('India')).toBe(true);
    expect(isIndiaTeamFilter('भारत')).toBe(true);
    expect(isIndiaTeamFilter('Australia')).toBe(false);
  });

  it('keeps announced fixture count stable', () => {
    expect(INDIA_MENS_ANNOUNCED_FIXTURES.length).toBeGreaterThanOrEqual(12);
  });
});

/**
 * BCCI-announced India men's senior international fixtures.
 * Used when Latiyal upcoming/series feeds have not published match rows yet
 * (common for newly announced tours). Keep venues/dates in sync with BCCI notices.
 *
 * Sources: BCCI/ICC home-season release (Mar 2026); 1st SL ODI moved Delhi → Visakhapatnam (Nov 2026).
 */

export type IndiaMensFixture = {
  opponent: string;
  matchType: 'ODI' | 'T20' | 'Test';
  series: string;
  /** Display date, e.g. "13 Dec 2026, Sunday" */
  date: string;
  time: string;
  venue: string;
  /** UTC ms for sorting / "still upcoming" filter */
  startsAt: number;
  labelHi?: string;
  labelEn?: string;
};

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Build a UTC instant for an IST local wall time. */
function ist(y: number, month1: number, day: number, hour24: number, minute = 0): number {
  return Date.UTC(y, month1 - 1, day, hour24, minute) - IST_OFFSET_MS;
}

/** Remaining / near-term India men's home fixtures (filter by `startsAt` at runtime). */
export const INDIA_MENS_ANNOUNCED_FIXTURES: IndiaMensFixture[] = [
  // Sri Lanka tour of India — ODIs
  {
    opponent: 'Sri Lanka',
    matchType: 'ODI',
    series: 'Sri Lanka tour of India 2026',
    date: '13 Dec 2026, Sunday',
    time: '02:00 PM',
    venue: 'Visakhapatnam',
    startsAt: ist(2026, 12, 13, 14, 0),
    labelHi: 'पहला वनडे',
    labelEn: '1st ODI',
  },
  {
    opponent: 'Sri Lanka',
    matchType: 'ODI',
    series: 'Sri Lanka tour of India 2026',
    date: '16 Dec 2026, Wednesday',
    time: '02:00 PM',
    venue: 'Bengaluru',
    startsAt: ist(2026, 12, 16, 14, 0),
    labelHi: 'दूसरा वनडे',
    labelEn: '2nd ODI',
  },
  {
    opponent: 'Sri Lanka',
    matchType: 'ODI',
    series: 'Sri Lanka tour of India 2026',
    date: '19 Dec 2026, Saturday',
    time: '02:00 PM',
    venue: 'Ahmedabad',
    startsAt: ist(2026, 12, 19, 14, 0),
    labelHi: 'तीसरा वनडे',
    labelEn: '3rd ODI',
  },
  // Sri Lanka — T20Is
  {
    opponent: 'Sri Lanka',
    matchType: 'T20',
    series: 'Sri Lanka tour of India 2026',
    date: '22 Dec 2026, Tuesday',
    time: '07:00 PM',
    venue: 'Rajkot',
    startsAt: ist(2026, 12, 22, 19, 0),
    labelHi: 'पहला टी20',
    labelEn: '1st T20I',
  },
  {
    opponent: 'Sri Lanka',
    matchType: 'T20',
    series: 'Sri Lanka tour of India 2026',
    date: '24 Dec 2026, Thursday',
    time: '07:00 PM',
    venue: 'Cuttack',
    startsAt: ist(2026, 12, 24, 19, 0),
    labelHi: 'दूसरा टी20',
    labelEn: '2nd T20I',
  },
  {
    opponent: 'Sri Lanka',
    matchType: 'T20',
    series: 'Sri Lanka tour of India 2026',
    date: '27 Dec 2026, Sunday',
    time: '07:00 PM',
    venue: 'Pune',
    startsAt: ist(2026, 12, 27, 19, 0),
    labelHi: 'तीसरा टी20',
    labelEn: '3rd T20I',
  },
  // Zimbabwe ODIs — Jan 2027
  {
    opponent: 'Zimbabwe',
    matchType: 'ODI',
    series: 'Zimbabwe tour of India 2027',
    date: '03 Jan 2027, Sunday',
    time: '01:30 PM',
    venue: 'Kolkata',
    startsAt: ist(2027, 1, 3, 13, 30),
    labelHi: 'पहला वनडे',
    labelEn: '1st ODI',
  },
  {
    opponent: 'Zimbabwe',
    matchType: 'ODI',
    series: 'Zimbabwe tour of India 2027',
    date: '06 Jan 2027, Wednesday',
    time: '01:30 PM',
    venue: 'Hyderabad',
    startsAt: ist(2027, 1, 6, 13, 30),
    labelHi: 'दूसरा वनडे',
    labelEn: '2nd ODI',
  },
  {
    opponent: 'Zimbabwe',
    matchType: 'ODI',
    series: 'Zimbabwe tour of India 2027',
    date: '09 Jan 2027, Saturday',
    time: '01:30 PM',
    venue: 'Mumbai',
    startsAt: ist(2027, 1, 9, 13, 30),
    labelHi: 'तीसरा वनडे',
    labelEn: '3rd ODI',
  },
  // Australia Tests — Border-Gavaskar (home)
  {
    opponent: 'Australia',
    matchType: 'Test',
    series: 'Australia tour of India 2027 (Border-Gavaskar Trophy)',
    date: '21 Jan 2027, Thursday',
    time: '09:30 AM',
    venue: 'Nagpur',
    startsAt: ist(2027, 1, 21, 9, 30),
    labelHi: 'पहला टेस्ट',
    labelEn: '1st Test',
  },
  {
    opponent: 'Australia',
    matchType: 'Test',
    series: 'Australia tour of India 2027 (Border-Gavaskar Trophy)',
    date: '29 Jan 2027, Friday',
    time: '09:30 AM',
    venue: 'Chennai',
    startsAt: ist(2027, 1, 29, 9, 30),
    labelHi: 'दूसरा टेस्ट',
    labelEn: '2nd Test',
  },
  {
    opponent: 'Australia',
    matchType: 'Test',
    series: 'Australia tour of India 2027 (Border-Gavaskar Trophy)',
    date: '11 Feb 2027, Thursday',
    time: '09:30 AM',
    venue: 'Guwahati',
    startsAt: ist(2027, 2, 11, 9, 30),
    labelHi: 'तीसरा टेस्ट',
    labelEn: '3rd Test',
  },
];

export type UpcomingScheduleRow = {
  matchId: number | null;
  teams: [string, string];
  opponent: string;
  matchType: string;
  series: string;
  date: string;
  time: string;
  venue: string | null;
  statusDetail: string;
  tier: 'senior_men';
  sortKey: number;
  labelHi?: string;
  labelEn?: string;
  source: 'announced_schedule';
};

/** India men's announced fixtures still ahead of `now` (default: now). */
export function indiaMensUpcomingFromAnnounced(
  nowMs: number = Date.now(),
  format: 'T20' | 'ODI' | 'Test' | null = null,
): UpcomingScheduleRow[] {
  const graceMs = 6 * 60 * 60 * 1000; // keep listing until ~6h after start
  return INDIA_MENS_ANNOUNCED_FIXTURES.filter((f) => f.startsAt + graceMs >= nowMs)
    .filter((f) => {
      if (!format) return true;
      if (format === 'ODI') return f.matchType === 'ODI';
      if (format === 'T20') return f.matchType === 'T20';
      if (format === 'Test') return f.matchType === 'Test';
      return true;
    })
    .map((f) => ({
      matchId: null,
      teams: ['India', f.opponent] as [string, string],
      opponent: f.opponent,
      matchType: f.matchType,
      series: f.series,
      date: f.date,
      time: f.time,
      venue: f.venue,
      statusDetail: 'Upcoming',
      tier: 'senior_men' as const,
      sortKey: f.startsAt,
      labelHi: f.labelHi,
      labelEn: f.labelEn,
      source: 'announced_schedule' as const,
    }));
}

export function isIndiaTeamFilter(team: string | null | undefined): boolean {
  if (!team) return false;
  return /^(india|ind|bharat|भारत|इंडिया)$/i.test(team.trim());
}

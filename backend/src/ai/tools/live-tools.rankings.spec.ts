import { iccPlayerRankingType, normalizeIccRankingRows } from './live-tools';

describe('ICC playerRanking helpers', () => {
  it('maps format/kind/gender to Latiyal type codes', () => {
    expect(iccPlayerRankingType('Test', 'batting', 'male')).toBe('1');
    expect(iccPlayerRankingType('ODI', 'batting', 'male')).toBe('4');
    expect(iccPlayerRankingType('ODI', 'bowling', 'male')).toBe('5');
    expect(iccPlayerRankingType('T20', 'batting', 'male')).toBe('7');
    expect(iccPlayerRankingType('T20', 'bowling', 'male')).toBe('8');
    expect(iccPlayerRankingType('T20', 'allrounder', 'male')).toBe('9');
    expect(iccPlayerRankingType('ODI', 'batting', 'female')).toBe('10');
    expect(iccPlayerRankingType('T20', 'bowling', 'female')).toBe('14');
    expect(iccPlayerRankingType('Test', 'batting', 'female')).toBeNull();
  });

  it('normalizes mixed ranking row shapes', () => {
    const rows = normalizeIccRankingRows({
      data: [
        { rank: 2, player_name: 'B Player', country: 'AUS', rating: '850' },
        { position: 1, name: 'A Player', team: 'IND', points: 900 },
      ],
    });
    expect(rows).toEqual([
      { rank: 1, player: 'A Player', team: 'IND', rating: 900 },
      { rank: 2, player: 'B Player', team: 'AUS', rating: 850 },
    ]);
  });
});

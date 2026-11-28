-- AI assistant screen placements (live match AI + info AI).
ALTER TABLE `ads` MODIFY COLUMN `placement` ENUM(
  'HOME',
  'LIVE_SCREEN_1',
  'LIVE_SCREEN_2',
  'COMMENTARY',
  'SCORECARD',
  'HISTORY',
  'FANTASY',
  'OVERS',
  'TRACKER',
  'POINTS_TABLE',
  'GRAPHS',
  'INFO',
  'LIVE_MATCH_AI',
  'INFO_AI'
) NOT NULL;

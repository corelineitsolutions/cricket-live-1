-- Match start (first ball) auto-push; 2nd innings continues to use chase_handled.
ALTER TABLE `match_push_alerts`
  ADD COLUMN `match_start_handled` BOOLEAN NOT NULL DEFAULT false;

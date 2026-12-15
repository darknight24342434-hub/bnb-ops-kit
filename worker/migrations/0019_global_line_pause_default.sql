-- 0019: seed the global LINE pause switch.
--
-- Default is '1' (PAUSED) on purpose. A fresh environment must not be able to start
-- talking to real customers without someone explicitly turning it on.
--   '0' would mean: clone this environment, give it a valid LINE token, and it starts
--        sending to real customers with nobody having performed an "enable" action.
--   '1' means: a new environment sends nothing; someone notices, investigates, finds
--        this flag and opens it. Annoying, but safe -- trading a dangerous mistake
--        for a merely stupid one.
--
-- TO SEND MESSAGES YOU MUST EXPLICITLY SET THIS VALUE TO '0'.
-- Without this note the next person will spend half a day wondering why nothing sends:
-- a safe default must ship with the thing that keeps it from degrading into paralysis.
--
-- Zero impact on the existing production database: INSERT OR IGNORE, and that row
-- already exists there with value '1'.
INSERT OR IGNORE INTO app_settings (key, value, updated_at)
VALUES ('there_auto_reply_paused', '1', '2026-07-29T00:00:00.000Z');

-- Exact DECIMAL(30,10) values survive assignment, change detection and every write path
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9350.00 AND 9359.99;
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9370.00 AND 9379.99;
-- Adjacent values differing at 2^53: larger first, so a missed change is visible
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9350.00, '9007199254740993.0000000000');
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
UPDATE mvcc_boot.typed SET dc = '9007199254740992.0000000000' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- Smaller to larger: precision loss before change detection shows up here
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- Equal values with different trailing zeros are not a change and must not rewrite
UPDATE mvcc_boot.typed SET dc = '9007199254740993' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- NULL transitions through the exact-text storage
UPDATE mvcc_boot.typed SET dc = NULL WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, dc IS NULL AS isn, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
UPDATE mvcc_boot.typed SET dc = '9007199254740992.0000000000' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
UPDATE mvcc_boot.typed SET dc = NULL WHERE id = 9350.00;
UPDATE mvcc_boot.typed SET dc = NULL WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000' WHERE id = 9350.00;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- A decimal change alongside another assigned column: both must land
UPDATE mvcc_boot.typed SET dc = '9007199254740992.0000000000', ti = 42 WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, ti, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- A later SET item reads the just-assigned decimal from the working copy
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000', vc = CONCAT(SUBSTRING_INDEX(CAST(dc AS CHAR), '.', 1), '.') WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, vc, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- An earlier SET item still sees the pre-assignment value; the later assignment must land
UPDATE mvcc_boot.typed SET vc = CONCAT(SUBSTRING_INDEX(CAST(dc AS CHAR), '.', 1), '|'), dc = '9007199254740992.0000000000' WHERE id = 9350.00;
SELECT ROW_COUNT() AS affected;
SELECT id, vc, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- ON DUPLICATE KEY UPDATE both directions and the trailing-zero no-op
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9350.00, '9007199254740993.0000000000') ON DUPLICATE KEY UPDATE dc = VALUES(dc);
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9350.00, '9007199254740992.0000000000') ON DUPLICATE KEY UPDATE dc = VALUES(dc);
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9350.00, '9007199254740992') ON DUPLICATE KEY UPDATE dc = VALUES(dc);
SELECT ROW_COUNT() AS affected;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9350.00, '2.5') ON DUPLICATE KEY UPDATE dc = VALUES(dc), vc = CONCAT(VALUES(dc), '!');
SELECT ROW_COUNT() AS affected;
SELECT id, vc, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9350.00;
-- Index (kn) and primary-key reads agree on the exact stored decimal
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000' WHERE id = 9350.00;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9351.00, '9007199254740994.0000000000');
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE dc = '9007199254740994.0000000000';
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9351.00;
DELETE FROM mvcc_boot.typed WHERE id = 9351.00;
-- Rounding at the declared scale keeps its current behavior
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9354.00, '1.23456789015');
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9354.00;
-- REPLACE: an adjacent value is a real change in both directions
INSERT INTO mvcc_boot.typed (id, dc, vc) VALUES (9370.00, '9007199254740993.0000000000', 'r');
REPLACE INTO mvcc_boot.typed (id, dc, vc) VALUES (9370.00, '9007199254740992.0000000000', 'r');
SELECT ROW_COUNT() AS affected;
SELECT id, vc, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9370.00;
REPLACE INTO mvcc_boot.typed (id, dc, vc) VALUES (9370.00, '9007199254740993.0000000000', 'r');
SELECT ROW_COUNT() AS affected;
SELECT id, vc, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9370.00;
-- Leave the fixture exactly as test:setup created it
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9350.00 AND 9359.99;
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9370.00 AND 9379.99;
SELECT id, ti, si, mi, bi, dc, fl, db, d, t, dt, ts, y, ch, vc, HEX(vb), LENGTH(vb), js, dflt FROM mvcc_boot.typed ORDER BY id;

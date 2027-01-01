CREATE DATABASE IF NOT EXISTS mem_dec_wide_db;
USE mem_dec_wide_db;
CREATE TEMPORARY TABLE dw (id INT PRIMARY KEY, p DECIMAL(16,2), w DECIMAL(30,10), g INT, KEY kp (p), KEY kw (w));
INSERT INTO dw (id, p, w, g) VALUES (1, 9999999999999.98, 9007199254740992.0000000000, 1), (2, '9999999999999.99', '9007199254740993.0000000000', 1), (3, 9999999999999.99, '9007199254740993', 2), (4, -0.01, -0.0000000001, 2), (5, 0, 0, 3), (6, NULL, NULL, 3), (7, '-9999999999999.99', '-99999999999999999999.9999999999', NULL), (8, NULL, NULL, 4);
SELECT id, p, w FROM dw ORDER BY id;
-- Indexed equality on adjacent values above 2^53
SELECT id FROM dw WHERE p = 9999999999999.99 ORDER BY id;
SELECT id FROM dw WHERE w = '9007199254740993.0000000000' ORDER BY id;
SELECT id FROM dw WHERE w = 9007199254740992.0000000000 ORDER BY id;
-- Expressions on the column force a scan, which must return the same rows
SELECT id FROM dw WHERE w + 0 = 9007199254740993 ORDER BY id;
SELECT id FROM dw WHERE w > 9007199254740992.5 ORDER BY id;
SELECT id, w FROM dw WHERE w BETWEEN 9007199254740992.0000000000 AND 9007199254740992.9999999999 ORDER BY w, id;
-- Ordering
SELECT id, w FROM dw ORDER BY w DESC, id;
SELECT id, p FROM dw ORDER BY p, id;
-- Grouping includes the NULL group and a group whose values are all NULL
SELECT g, COUNT(*) AS n, COUNT(w) AS nw, SUM(w) AS sw, MIN(w) AS mn, MAX(p) AS mp FROM dw GROUP BY g ORDER BY g;
SELECT SUM(w) AS sw, MIN(p) AS mp FROM dw WHERE g = 4;
-- DISTINCT treats equal values with different trailing zeros as one value
SELECT DISTINCT w FROM dw WHERE id IN (1, 2, 3, 4) ORDER BY w;
SELECT MIN(w) AS mn, MAX(w) AS mx FROM dw;
-- Updates: a real adjacent change is counted, an equal value is not
UPDATE dw SET w = '9007199254740993.0000000000' WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, w FROM dw WHERE id = 1;
UPDATE dw SET w = 9007199254740993.0000000000 WHERE id = 1;
SELECT ROW_COUNT() AS affected;
UPDATE dw SET w = w - w WHERE id = 2;
SELECT id, w FROM dw WHERE id = 2;
SELECT id, p + 0.01 AS pp, w * 2 AS w2, w - w AS z FROM dw WHERE id IN (1, 4, 5, 6) ORDER BY id;
-- Exact equality join between a wide key and a wide column
CREATE TEMPORARY TABLE dw2 (k DECIMAL(30,10) PRIMARY KEY, tag VARCHAR(10));
INSERT INTO dw2 (k, tag) VALUES (9007199254740993.0000000000, 'x'), (9007199254740992.0000000000, 'y'), (-0.0000000001, 'z');
SELECT dw.id, dw2.tag FROM dw JOIN dw2 ON dw.w = dw2.k ORDER BY dw.id;
SELECT dw.id, dw2.tag FROM dw LEFT JOIN dw2 ON dw.w = dw2.k ORDER BY dw.id;
DELETE FROM dw WHERE w > 9007199254740992.5;
SELECT id, w FROM dw ORDER BY id;
USE _dynamodb;
DROP DATABASE mem_dec_wide_db;

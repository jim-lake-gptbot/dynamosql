CREATE DATABASE IF NOT EXISTS mem_dec_small_db;
USE mem_dec_small_db;
CREATE TEMPORARY TABLE dsm (id INT PRIMARY KEY, a DECIMAL(10,2), b DECIMAL(4,0), c DECIMAL(10,2), k DECIMAL(15,2), KEY ka (a));
INSERT INTO dsm (id, a, b, c, k) VALUES (1, 99999999.99, 9999, 99999999.99, 9999999999999.99), (2, -12345678.90, -1, 0.01, -0.01), (3, 0.00, 0, 0.00, 0.00), (4, 1234.56, 7, 1234.56, 100.00), (5, NULL, 5, NULL, NULL), (6, 42.50, NULL, 2.50, 10.00);
-- DECIMAL(10,2) times DECIMAL(4,0), and DECIMAL(10,2) times DECIMAL(10,2)
SELECT id, a * b AS ab, a * c AS ac FROM dsm ORDER BY id;
-- Nested expressions: product plus tax minus discount
SELECT id, a * b + a * 0.08 - 5.00 AS total FROM dsm ORDER BY id;
SELECT id, (a * c) * 1.0825 - 2.50 AS nested FROM dsm ORDER BY id;
SELECT id, a + c AS s, a - c AS d, k - a AS kd FROM dsm ORDER BY id;
-- Predicates and indexed lookup compared with a scan
SELECT id FROM dsm WHERE a * b > 1000000 ORDER BY id;
SELECT id, a FROM dsm WHERE a = 1234.56 ORDER BY id;
SELECT id FROM dsm WHERE a + 0 = 1234.56 ORDER BY id;
-- Aggregates over the same columns
SELECT SUM(a * b) AS s FROM dsm;
SELECT AVG(b) AS av FROM dsm;
SELECT SUM(c) AS s, MIN(a) AS mn, MAX(a) AS mx FROM dsm;
SELECT b, COUNT(*) AS n FROM dsm GROUP BY b ORDER BY b;
-- Unchanged updates do not count as changed rows
UPDATE dsm SET a = 1234.56 WHERE id = 4;
SELECT ROW_COUNT() AS affected;
UPDATE dsm SET k = k + 0 WHERE id <= 3;
SELECT ROW_COUNT() AS affected;
UPDATE dsm SET a = a - 0.01 WHERE id = 1;
SELECT id, a FROM dsm WHERE id = 1;
SELECT id, a, c, k FROM dsm ORDER BY id;
USE _dynamodb;
DROP DATABASE mem_dec_small_db;

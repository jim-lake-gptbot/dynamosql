CREATE DATABASE IF NOT EXISTS mem_dec_sum_db;
USE mem_dec_sum_db;
CREATE TEMPORARY TABLE ds (id INT PRIMARY KEY, m DECIMAL(15,2), g INT);
INSERT INTO ds (id, m, g) VALUES (1, 9999999999999.99, 1), (2, 9999999999999.99, 1), (3, 9999999999999.99, 1), (4, 9999999999999.99, 1), (5, 9999999999999.99, 1), (6, 9999999999999.99, 1), (7, 9999999999999.99, 1), (8, 9999999999999.99, 1), (9, 9999999999999.99, 1), (10, 9999999999999.99, 1), (11, -9999999999999.99, 1), (12, NULL, 1), (13, NULL, 2), (14, NULL, 2);
-- Nine terms stay below the safe integer limit, ten terms cross it
SELECT SUM(m) AS s, COUNT(m) AS nm FROM ds WHERE id <= 9;
SELECT SUM(m) AS s, COUNT(m) AS nm FROM ds WHERE id <= 10;
SELECT SUM(m) AS s, COUNT(m) AS nm FROM ds WHERE id <= 11;
SELECT AVG(m) AS a FROM ds WHERE id <= 10;
SELECT SUM(m) AS s, COUNT(*) AS n, COUNT(m) AS nm FROM ds;
-- Groups with only NULL values give NULL, and an empty set gives NULL
SELECT g, COUNT(*) AS n, SUM(m) AS s, MIN(m) AS mn, MAX(m) AS mx FROM ds GROUP BY g ORDER BY g;
SELECT SUM(m) AS s FROM ds WHERE g = 2;
SELECT AVG(m) AS a FROM ds WHERE g = 2;
SELECT SUM(m) AS s FROM ds WHERE id > 100;
-- A naive double sum loses the 1 between two values near 2^53
CREATE TEMPORARY TABLE ds2 (id INT PRIMARY KEY, w DECIMAL(30,10));
INSERT INTO ds2 (id, w) VALUES (1, 9007199254740993.0000000000), (2, 1.0000000000), (3, -9007199254740993.0000000000);
SELECT SUM(w) AS s FROM ds2;
SELECT SUM(w) AS s FROM ds2 WHERE id <> 2;
SELECT SUM(w) AS s FROM ds2 WHERE id <> 3;
USE _dynamodb;
DROP DATABASE mem_dec_sum_db;

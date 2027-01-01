CREATE DATABASE IF NOT EXISTS mem_zero_chain_db;
USE mem_zero_chain_db;
SET SESSION sql_mode = '';
CREATE TEMPORARY TABLE gz (id INT PRIMARY KEY, d DATE, s VARCHAR(40));
INSERT INTO gz VALUES (1, '2020-01-01', 'a');
-- a chained SET item reads the zero date stored by the earlier item of the same UPDATE
UPDATE gz SET d = '2020-02-31', s = d WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz;
UPDATE gz SET d = '2020-04-31', s = CONCAT('[', d, ']') WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz;
-- a valid date assigned in the same statement still reads back normally
UPDATE gz SET d = '2020-06-15', s = CONCAT('[', d, ']') WHERE id = 1;
SELECT CAST(d AS CHAR) AS cd, s FROM gz;
-- explicit NULL stays NULL through storage and a chained read
UPDATE gz SET d = NULL, s = CONCAT('[', d, ']') WHERE id = 1;
SELECT d IS NULL AS is_null, s FROM gz;
-- ODKU chained reads, including VALUES() of the stored zero date
UPDATE gz SET d = '2020-08-20', s = 'b' WHERE id = 1;
INSERT INTO gz VALUES (1, '2020-05-05', 'x') ON DUPLICATE KEY UPDATE d = '2020-02-31', s = CONCAT('[', d, ']');
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz;
INSERT INTO gz VALUES (1, '2020-04-31', 'y') ON DUPLICATE KEY UPDATE d = VALUES(d), s = CONCAT('[', VALUES(d), ']');
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz;
-- net-zero re-assignment of the stored zero date is not a change and must not stamp ON UPDATE
CREATE TEMPORARY TABLE gzu (id INT PRIMARY KEY, d DATE, s VARCHAR(40), u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP);
SET TIMESTAMP = 1700000100;
INSERT INTO gzu (id, d, s) VALUES (1, '2020-01-01', 'a');
SET TIMESTAMP = 1700000200;
UPDATE gzu SET d = '2020-02-31' WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd1, CAST(u AS CHAR) AS cu1 FROM gzu;
SET TIMESTAMP = 1700000300;
UPDATE gzu SET d = '2020-02-31' WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd2, CAST(u AS CHAR) AS cu2 FROM gzu;
SET TIMESTAMP = 1700000400;
UPDATE gzu SET d = d WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(u AS CHAR) AS cu3 FROM gzu;
SET TIMESTAMP = 1700000500;
UPDATE gzu SET d = CONCAT(d, '') WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd4, CAST(u AS CHAR) AS cu4 FROM gzu;
SET TIMESTAMP = 1700000600;
UPDATE gzu SET d = '2020-07-01', s = CONCAT('[', d, ']') WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd5, CAST(u AS CHAR) AS cu5, s FROM gzu;
-- fractional precision: the stored and chained readings use the fsp zero spelling
CREATE TEMPORARY TABLE gz3 (id INT PRIMARY KEY, dt DATETIME(3), ts TIMESTAMP(3) NULL, s VARCHAR(100));
INSERT INTO gz3 VALUES (1, '2020-02-31 10:11:12', '2020-02-31 10:11:12', 'a');
SELECT CAST(dt AS CHAR) AS cdt0, CAST(ts AS CHAR) AS cts0 FROM gz3;
UPDATE gz3 SET dt = '2020-04-31', ts = '2020-04-31', s = CONCAT('[', dt, ']/[', ts, ']') WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(dt AS CHAR) AS cdt, CAST(ts AS CHAR) AS cts, s FROM gz3;
UPDATE gz3 SET dt = NULL, s = CONCAT('[', IFNULL(dt, 'N'), ']') WHERE id = 1;
SELECT dt IS NULL AS dt_null, s FROM gz3;
-- ENGINE=MEMORY tables behave the same as TEMPORARY for the chained shapes
DROP TABLE IF EXISTS gz_mem;
CREATE TABLE gz_mem (id INT PRIMARY KEY, d DATE, s VARCHAR(40)) ENGINE=MEMORY;
INSERT INTO gz_mem VALUES (1, '2020-01-01', 'a');
UPDATE gz_mem SET d = '2020-02-31', s = CONCAT('[', d, ']') WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz_mem;
INSERT INTO gz_mem VALUES (1, '2020-04-31', 'y') ON DUPLICATE KEY UPDATE d = VALUES(d), s = CONCAT('[', d, ']');
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd, s FROM gz_mem;
DROP TABLE gz_mem;
-- strict round-trips: d = d and an explicit zero under STRICT_TRANS_TABLES match MySQL
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION';
UPDATE gz SET d = d WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd FROM gz;
SET SESSION sql_mode = 'STRICT_TRANS_TABLES';
UPDATE gz SET d = '0000-00-00' WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT CAST(d AS CHAR) AS cd FROM gz;
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION';
USE _dynamodb;
DROP DATABASE mem_zero_chain_db;

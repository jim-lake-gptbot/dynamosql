CREATE DATABASE IF NOT EXISTS b5_upd;
USE b5_upd;
SET TIMESTAMP = 1700000100;
CREATE TEMPORARY TABLE ou (
  id INT PRIMARY KEY,
  v INT DEFAULT 0,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  u3 DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
INSERT INTO ou (id) VALUES (1);
SET TIMESTAMP = 1700000200.5;
UPDATE ou SET v = 1 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000300;
UPDATE ou SET v = 1 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000400;
UPDATE ou SET u = u WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000500;
UPDATE ou SET u = '2020-01-01 00:00:00', v = 2 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000600;
UPDATE ou SET u3 = NOW(3) WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000700;
UPDATE ou SET v = 3 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700000800;
UPDATE ou SET v = 4 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
CREATE TEMPORARY TABLE ou_syn (
  id INT PRIMARY KEY,
  v INT DEFAULT 0,
  a DATETIME(0) DEFAULT NOW() ON UPDATE NOW(),
  b DATETIME(3) DEFAULT NOW(3) ON UPDATE NOW(3),
  c DATETIME(6) DEFAULT LOCALTIME(6) ON UPDATE LOCALTIME(6),
  d DATETIME(6) DEFAULT LOCALTIMESTAMP(6) ON UPDATE LOCALTIMESTAMP(6)
);
INSERT INTO ou_syn (id) VALUES (1);
SET TIMESTAMP = 1700001000.25;
UPDATE ou_syn SET v = 1 WHERE id = 1;
SELECT id, v, CAST(a AS CHAR) AS ca, CAST(b AS CHAR) AS cb, CAST(c AS CHAR) AS cc, CAST(d AS CHAR) AS cd FROM ou_syn ORDER BY id;
CREATE TEMPORARY TABLE ou_mix (
  id INT PRIMARY KEY,
  v INT DEFAULT 0,
  t TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  nn DATETIME NULL ON UPDATE CURRENT_TIMESTAMP
);
SET TIMESTAMP = 1700001100.000001;
INSERT INTO ou_mix (id) VALUES (1);
SET TIMESTAMP = 1700001200.654321;
UPDATE ou_mix SET v = 1 WHERE id = 1;
SELECT id, v, CAST(t AS CHAR) AS ct, CAST(nn AS CHAR) AS cnn FROM ou_mix ORDER BY id;
CREATE TEMPORARY TABLE mt_a (id INT PRIMARY KEY, v INT);
CREATE TEMPORARY TABLE mt_b (id INT PRIMARY KEY, w INT, mu DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP);
INSERT INTO mt_a VALUES (1, 10), (2, 20);
INSERT INTO mt_b (id, w) VALUES (1, 100), (2, 200);
SET TIMESTAMP = 1700001300;
UPDATE mt_a a JOIN mt_b b ON a.id = b.id SET a.v = a.v + 1, b.w = b.w + 1 WHERE a.id = 1;
SELECT a.id, a.v, b.w, CAST(b.mu AS CHAR) AS cmu FROM mt_a a JOIN mt_b b ON a.id = b.id ORDER BY a.id;
UPDATE mt_a a JOIN mt_b b ON a.id = b.id SET a.v = 99 WHERE a.id = 2;
SELECT a.id, a.v, b.w, CAST(b.mu AS CHAR) AS cmu FROM mt_a a JOIN mt_b b ON a.id = b.id ORDER BY a.id;
CREATE TEMPORARY TABLE ou_ord (
  id INT PRIMARY KEY,
  k INT,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_ord (id, k) VALUES (1, 1), (2, 2), (3, 3);
SET TIMESTAMP = 1700001400;
UPDATE ou_ord SET k = k + 10 ORDER BY id DESC LIMIT 2;
SELECT id, k, CAST(u AS CHAR) AS cu FROM ou_ord ORDER BY id;
CREATE TEMPORARY TABLE ou_ign (
  id INT PRIMARY KEY,
  k INT NOT NULL,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_ign (id, k) VALUES (1, 1), (2, 2);
SET TIMESTAMP = 1700001500;
UPDATE IGNORE ou_ign SET k = k + 1 WHERE id = 1;
SELECT id, k, CAST(u AS CHAR) AS cu FROM ou_ign ORDER BY id;
CREATE TEMPORARY TABLE ou_dup (
  id INT PRIMARY KEY,
  v INT,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  w VARCHAR(5) DEFAULT 'wd'
);
INSERT INTO ou_dup (id, v) VALUES (1, 5);
SET TIMESTAMP = 1700001600;
INSERT INTO ou_dup (id, v) VALUES (1, 5) ON DUPLICATE KEY UPDATE v = VALUES(v);
SELECT id, v, CAST(u AS CHAR) AS cu, w FROM ou_dup ORDER BY id;
INSERT INTO ou_dup (id, v) VALUES (1, 6) ON DUPLICATE KEY UPDATE v = VALUES(v);
SELECT id, v, CAST(u AS CHAR) AS cu, w FROM ou_dup ORDER BY id;
INSERT INTO ou_dup (id, v) VALUES (1, 7) ON DUPLICATE KEY UPDATE w = VALUES(w), v = VALUES(v);
SELECT id, v, CAST(u AS CHAR) AS cu, w FROM ou_dup ORDER BY id;
SET TIMESTAMP = 1700001700;
START TRANSACTION;
UPDATE ou_dup SET v = 50 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_dup ORDER BY id;
ROLLBACK;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_dup ORDER BY id;
CREATE TEMPORARY TABLE ou_nz (
  id INT PRIMARY KEY,
  v INT NOT NULL,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_nz VALUES (1, 5, '2001-01-01 00:00:00'), (2, 5, '2001-01-01 00:00:00');
-- Net-zero double assignment: the row does not change, so no automatic timestamp
SET TIMESTAMP = 1700001800;
UPDATE ou_nz SET v = v + 1, v = v - 1 WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz ORDER BY id;
-- A batch with both outcomes: only the row whose value changes is stamped
SET TIMESTAMP = 1700001900;
UPDATE ou_nz SET v = CASE id WHEN 1 THEN v + 1 ELSE v END WHERE id IN (1, 2);
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz ORDER BY id;
-- ODKU net-zero is not a change, the ODKU that changes the row is
SET TIMESTAMP = 1700002000;
INSERT INTO ou_nz (id, v) VALUES (2, 5) ON DUPLICATE KEY UPDATE v = v + 1, v = v - 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz WHERE id = 2;
SET TIMESTAMP = 1700002100;
INSERT INTO ou_nz (id, v) VALUES (1, 100) ON DUPLICATE KEY UPDATE v = VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz WHERE id = 1;
-- An explicitly assigned timestamp wins, even when another column changes
SET TIMESTAMP = 1700002200;
UPDATE ou_nz SET v = v + 1, u = '2003-03-03 03:03:03' WHERE id = 2;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz WHERE id = 2;
-- Net-zero pair plus an explicit timestamp in the same statement: the row changes only through u
SET TIMESTAMP = 1700002300;
INSERT INTO ou_nz VALUES (3, 7, '2001-01-01 00:00:00');
SELECT ROW_COUNT() AS affected;
UPDATE ou_nz SET v = v + 1, v = v - 1, u = '2003-03-03 03:03:03' WHERE id = 3;
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(u AS CHAR) AS cu FROM ou_nz WHERE id = 3;
-- A batch where one row nets to zero on every column and the other changes only a plain column: only the changed row is stamped
CREATE TEMPORARY TABLE ou_nz2 (
  id INT PRIMARY KEY,
  v INT NOT NULL,
  w INT NOT NULL DEFAULT 0,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_nz2 VALUES (1, 5, 1, '2001-01-01 00:00:00'), (2, 5, 1, '2001-01-01 00:00:00');
SET TIMESTAMP = 1700002400;
UPDATE ou_nz2 SET v = v + 1, v = v - 1, w = CASE id WHEN 1 THEN w ELSE 99 END WHERE id IN (1, 2);
SELECT ROW_COUNT() AS affected;
SELECT id, v, w, CAST(u AS CHAR) AS cu FROM ou_nz2 ORDER BY id;
-- A round-trip of the stored temporal, binary or JSON value is not a change
CREATE TEMPORARY TABLE ou_rt (
  id INT PRIMARY KEY,
  v INT NOT NULL DEFAULT 0,
  p DATETIME NULL,
  ts TIMESTAMP NULL DEFAULT NULL,
  b VARBINARY(16) NULL,
  j JSON NULL,
  u DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_rt VALUES (1, 1, '2020-05-06 07:08:09', '2021-01-02 03:04:05', x'01020304', '{"a":1,"b":[2,3]}', '2019-09-09 09:09:09');
INSERT INTO ou_rt VALUES (2, 2, '2020-05-06 07:08:09', '2021-01-02 03:04:05', x'01020304', '{"a":1,"b":[2,3]}', '2019-09-09 09:09:09');
SET TIMESTAMP = 1700002500;
UPDATE ou_rt SET p = CAST(p AS CHAR), ts = CAST(ts AS CHAR), b = CAST(b AS BINARY), j = CAST(j AS JSON) WHERE id = 1;
UPDATE ou_rt SET p = p + INTERVAL 0 SECOND, ts = ts + INTERVAL 0 SECOND WHERE id = 1;
UPDATE ou_rt SET j = '{"b":[2,3],"a":1}' WHERE id = 1;
-- An ODKU whose items all return the stored values is not a change
INSERT INTO ou_rt (id, v) VALUES (1, 7) ON DUPLICATE KEY UPDATE v = v + 0, p = CAST(p AS CHAR), b = CAST(b AS BINARY);
SELECT id, v, CAST(p AS CHAR) AS cp, CAST(ts AS CHAR) AS cts, HEX(b) AS cb, (j = CAST('{"a":1,"b":[2,3]}' AS JSON)) AS j_same, CAST(u AS CHAR) AS cu FROM ou_rt WHERE id = 1;
-- A batch where only one row's value changes: changed 1, and only that row is stamped
UPDATE ou_rt SET p = CASE id WHEN 1 THEN p + INTERVAL 0 SECOND ELSE '2005-05-05 05:05:05' END, v = v + CASE id WHEN 1 THEN 0 ELSE 1 END WHERE id IN (1, 2);
SELECT id, v, CAST(p AS CHAR) AS cp, CAST(u AS CHAR) AS cu FROM ou_rt ORDER BY id;
-- A control ODKU that changes a row stamps the ON UPDATE column
INSERT INTO ou_rt (id, v) VALUES (1, 8) ON DUPLICATE KEY UPDATE v = VALUES(v), p = CAST(p AS CHAR);
SELECT id, v, CAST(p AS CHAR) AS cp, CAST(u AS CHAR) AS cu FROM ou_rt WHERE id = 1;
-- An unchanged-on-paper assignment to an ON UPDATE column must not stamp the other one
SET TIMESTAMP = 1700002600;
UPDATE ou SET u3 = CAST(u3 AS CHAR) WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
SET TIMESTAMP = 1700002700;
UPDATE ou SET u = CAST(u AS CHAR), v = v + 1 WHERE id = 1;
SELECT id, v, CAST(u AS CHAR) AS cu, CAST(u3 AS CHAR) AS cu3 FROM ou ORDER BY id;
-- REPLACE of a row identical in every column is one affected row, a real change is two
CREATE TEMPORARY TABLE ou_rp (id INT PRIMARY KEY, p DATETIME NOT NULL, b VARBINARY(8) NOT NULL);
INSERT INTO ou_rp VALUES (1, '2020-05-06 07:08:09', x'01020304');
REPLACE INTO ou_rp VALUES (1, '2020-05-06 07:08:09', x'01020304');
SELECT ROW_COUNT() AS affected;
REPLACE INTO ou_rp VALUES (1, '2021-01-01 00:00:00', x'01020304');
SELECT ROW_COUNT() AS affected;
-- Column-name case variants: net-zero stays un-stamped and an explicitly assigned timestamp still suppresses
CREATE TEMPORARY TABLE ou_case (
  id INT PRIMARY KEY,
  v INT NOT NULL,
  updatedat DATETIME NOT NULL DEFAULT '2001-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_case (Id, V, UpdatedAt) VALUES (1, 5, '2001-01-01 00:00:00'), (2, 5, '2001-01-01 00:00:00');
SET TIMESTAMP = 1700003000;
UPDATE ou_case SET V = 5, v = 5 WHERE Id = 1;
SELECT ROW_COUNT() AS affected;
SELECT Id, V, CAST(UpdatedAt AS CHAR) AS cu FROM ou_case ORDER BY Id;
UPDATE ou_case SET V = V + 1, v = V - 1 WHERE Id = 1;
SELECT ROW_COUNT() AS affected;
SELECT Id, V, CAST(UpdatedAt AS CHAR) AS cu FROM ou_case ORDER BY Id;
SET TIMESTAMP = 1700003200;
UPDATE ou_case SET V = 7, UpdatedAt = '2003-03-03 03:03:03' WHERE Id = 2;
SELECT ROW_COUNT() AS affected;
SELECT Id, V, CAST(UpdatedAt AS CHAR) AS cu FROM ou_case ORDER BY Id;
SET TIMESTAMP = 1700003300;
INSERT INTO ou_case (id, v, updatedat) VALUES (2, 9, '2001-01-01 00:00:00') ON DUPLICATE KEY UPDATE V = VALUES(V), UpdatedAt = '2004-04-04 04:04:04', v = v;
SELECT ROW_COUNT() AS affected;
SELECT Id, V, CAST(UpdatedAt AS CHAR) AS cu FROM ou_case ORDER BY Id;
DROP TABLE ou_case;
-- Mixed-case column definitions with ON UPDATE CURRENT_TIMESTAMP
CREATE TEMPORARY TABLE ou_mixed (
  Id INT PRIMARY KEY,
  V INT,
  Stamp DATETIME NOT NULL DEFAULT '2001-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP
);
SET TIMESTAMP = 1700003400;
INSERT INTO ou_mixed (Id, V) VALUES (1, 1);
SELECT Id, V, CAST(Stamp AS CHAR) AS cs FROM ou_mixed ORDER BY Id;
UPDATE ou_mixed SET V = 2 WHERE Id = 1;
SELECT Id, V, CAST(Stamp AS CHAR) AS cs FROM ou_mixed ORDER BY Id;
INSERT INTO ou_mixed (Id, V) VALUES (1, 3) ON DUPLICATE KEY UPDATE V = VALUES(V);
SELECT Id, V, CAST(Stamp AS CHAR) AS cs FROM ou_mixed ORDER BY Id;
REPLACE INTO ou_mixed (Id, V) VALUES (1, 4);
SELECT Id, V, CAST(Stamp AS CHAR) AS cs FROM ou_mixed ORDER BY Id;
DROP TABLE ou_mixed;
-- Fractional TIME changes drive the automatic timestamp
CREATE TEMPORARY TABLE ou_time (
  id INT PRIMARY KEY,
  t TIME(3) NOT NULL DEFAULT '00:00:00.000',
  stamp DATETIME NOT NULL DEFAULT '2001-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP
);
INSERT INTO ou_time VALUES (1, '00:00:00.500', '2001-01-01 00:00:00'), (2, '00:00:00.500', '2001-01-01 00:00:00'), (3, '-00:00:00.500', '2001-01-01 00:00:00');
-- A real fractional change stamps
SET TIMESTAMP = 1700004000;
UPDATE ou_time SET t = '00:00:01.000' WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(t AS CHAR) AS ct, CAST(stamp AS CHAR) AS cs FROM ou_time ORDER BY id;
-- The same instant in another spelling is not a change and does not stamp
SET TIMESTAMP = 1700004100;
UPDATE ou_time SET t = '0:0:0.5' WHERE id = 2;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(t AS CHAR) AS ct, CAST(stamp AS CHAR) AS cs FROM ou_time ORDER BY id;
-- t = t leaves the timestamp alone
SET TIMESTAMP = 1700004200;
UPDATE ou_time SET t = t WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(t AS CHAR) AS ct, CAST(stamp AS CHAR) AS cs FROM ou_time ORDER BY id;
-- A negative fractional transition stamps
SET TIMESTAMP = 1700004300;
UPDATE ou_time SET t = '-00:00:01.000' WHERE id = 3;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(t AS CHAR) AS ct, CAST(stamp AS CHAR) AS cs FROM ou_time ORDER BY id;
DROP TABLE ou_time;
SET TIMESTAMP = DEFAULT;
USE _dynamodb;
DROP DATABASE b5_upd;

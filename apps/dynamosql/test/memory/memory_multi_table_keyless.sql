CREATE DATABASE IF NOT EXISTS mem_mt_keyless;
USE mem_mt_keyless;
CREATE TEMPORARY TABLE k (id INT, v INT);
CREATE TEMPORARY TABLE s (id INT PRIMARY KEY, w INT);
INSERT INTO k (id, v) VALUES (1, 10), (2, 20), (2, 21), (3, 30);
INSERT INTO s (id, w) VALUES (2, 200), (3, 300), (4, 400);

UPDATE k JOIN s ON k.id = s.id SET k.v = k.v + s.w;
SELECT id, v FROM k ORDER BY id, v;

UPDATE k, s SET s.w = s.w + k.v WHERE k.id = s.id AND k.v > 100;
SELECT id, w FROM s ORDER BY id;

UPDATE k JOIN (SELECT id, w FROM s) AS d ON k.id = d.id SET k.v = d.w;
SELECT id, v FROM k ORDER BY id, v;

DELETE k FROM k JOIN s ON k.id = s.id WHERE s.w > 250;
SELECT id, v FROM k ORDER BY id, v;
SELECT id, w FROM s ORDER BY id;

DELETE k, s FROM k JOIN s ON k.id = s.id;
SELECT id, v FROM k ORDER BY id, v;
SELECT id, w FROM s ORDER BY id;

USE _dynamodb;
DROP DATABASE mem_mt_keyless;

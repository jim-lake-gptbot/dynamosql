CREATE DATABASE IF NOT EXISTS mem_mt_cpk;
USE mem_mt_cpk;
CREATE TEMPORARY TABLE c (a INT, b INT, c VARCHAR(5), v INT, PRIMARY KEY (a, b, c));
CREATE TEMPORARY TABLE r (a INT, b INT, c VARCHAR(5), w INT, PRIMARY KEY (a, b, c));
INSERT INTO c (a, b, c, v) VALUES (1, 1, 'x', 10), (1, 1, 'y', 11), (1, 2, 'x', 12), (2, 1, 'x', 20);
INSERT INTO r (a, b, c, w) VALUES (1, 1, 'x', 100), (1, 2, 'x', 200), (2, 1, 'x', 300), (9, 9, 'z', 900);

UPDATE c JOIN r ON c.a = r.a AND c.b = r.b AND c.c = r.c SET c.v = c.v + r.w;
SELECT a, b, c, v FROM c ORDER BY a, b, c;

UPDATE c, r SET r.w = r.w + 1 WHERE c.a = r.a AND c.b = r.b AND c.c = r.c AND c.v > 100;
SELECT a, b, c, w FROM r ORDER BY a, b, c;

UPDATE c JOIN (SELECT a, b, c, w FROM r) AS d ON c.a = d.a AND c.b = d.b AND c.c = d.c SET c.v = d.w * 2;
SELECT a, b, c, v FROM c ORDER BY a, b, c;

DELETE c FROM c JOIN r ON c.a = r.a AND c.b = r.b AND c.c = r.c WHERE r.w > 250;
SELECT a, b, c, v FROM c ORDER BY a, b, c;
SELECT a, b, c, w FROM r ORDER BY a, b, c;

DELETE c, r FROM c JOIN r ON c.a = r.a AND c.b = r.b AND c.c = r.c;
SELECT a, b, c, v FROM c ORDER BY a, b, c;
SELECT a, b, c, w FROM r ORDER BY a, b, c;

USE _dynamodb;
DROP DATABASE mem_mt_cpk;

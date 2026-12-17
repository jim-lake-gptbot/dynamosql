DROP DATABASE IF EXISTS zz_autotx_multi_err;
CREATE DATABASE zz_autotx_multi_err;
USE zz_autotx_multi_err;
CREATE TEMPORARY TABLE a (id INT PRIMARY KEY, v INT);
CREATE TEMPORARY TABLE b (id INT PRIMARY KEY, w INT NOT NULL, UNIQUE KEY bw (w));

INSERT INTO a (id, v) VALUES (1, 10), (2, 20);
INSERT INTO b (id, w) VALUES (1, 100), (2, 200);

BEGIN;
UPDATE a, b SET a.v = a.v + 1, b.w = 100 WHERE a.id = b.id;
COMMIT;
SELECT id, v FROM a ORDER BY id;
SELECT id, w FROM b ORDER BY id;

UPDATE a, b SET a.v = a.v + 1, b.w = NULL WHERE a.id = b.id;
SELECT id, v FROM a ORDER BY id;
SELECT id, w FROM b ORDER BY id;

DROP DATABASE zz_autotx_multi_err;

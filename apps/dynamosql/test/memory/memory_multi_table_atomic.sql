DROP DATABASE IF EXISTS zz_autotx_multi;
CREATE DATABASE zz_autotx_multi;
USE zz_autotx_multi;
CREATE TEMPORARY TABLE a (id INT PRIMARY KEY, v INT);
CREATE TEMPORARY TABLE b (id INT PRIMARY KEY, w INT NOT NULL, UNIQUE KEY bw (w));
CREATE TEMPORARY TABLE m (id INT PRIMARY KEY, v INT);
CREATE TEMPORARY TABLE m_copy (id INT PRIMARY KEY, v INT);

INSERT INTO a (id, v) VALUES (1, 10), (2, 20);
INSERT INTO b (id, w) VALUES (1, 100), (2, 200);
INSERT INTO m (id, v) VALUES (1, 1), (2, 2), (3, 3);
INSERT INTO m_copy (id, v) SELECT id, v FROM m;

UPDATE a, b SET a.v = a.v + 1, b.w = b.w + 1 WHERE a.id = b.id;
SELECT id, v FROM a ORDER BY id;
SELECT id, w FROM b ORDER BY id;

UPDATE m AS x JOIN m_copy AS y ON y.id = x.id SET x.v = y.v + 5;
SELECT id, v FROM m ORDER BY id;

DELETE x FROM m AS x JOIN m_copy AS y ON x.id = y.id AND y.id = 2;
SELECT id, v FROM m ORDER BY id;

DROP TEMPORARY TABLE m_copy;
DROP TEMPORARY TABLE m;
DROP DATABASE zz_autotx_multi;

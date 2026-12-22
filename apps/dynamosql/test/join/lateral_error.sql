CREATE DATABASE IF NOT EXISTS mem_lateral_err;
CREATE TEMPORARY TABLE mem_lateral_err.t1 (id INT PRIMARY KEY, a INT);
CREATE TEMPORARY TABLE mem_lateral_err.t2 (id INT PRIMARY KEY, a INT, x INT);
CREATE TEMPORARY TABLE mem_lateral_err.t3 (id INT PRIMARY KEY, a INT);
INSERT INTO mem_lateral_err.t1 (id, a) VALUES (1, 1), (2, 2);
INSERT INTO mem_lateral_err.t2 (id, a, x) VALUES (1, 1, 10), (2, 2, 20);
INSERT INTO mem_lateral_err.t3 (id, a) VALUES (1, 1), (2, 2);

-- RIGHT JOIN LATERAL is not allowed
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral_err.t1 RIGHT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral_err.t2 WHERE t2.a = t1.a) d ON TRUE;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral_err.t1 RIGHT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral_err.t2 WHERE t2.a = t1.a) d ON d.x > 1;

-- A LATERAL derived table cannot reference a table to its right
SELECT t1.id AS t1_id, d.a AS a FROM mem_lateral_err.t1 JOIN LATERAL (SELECT t3.a AS a) d ON TRUE JOIN mem_lateral_err.t3 ON t3.a = t1.a;

-- An outer reference without LATERAL is not allowed
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral_err.t1 JOIN (SELECT t2.x AS x FROM mem_lateral_err.t2 WHERE t2.a = t1.a) d ON TRUE;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral_err.t1, (SELECT t2.x AS x FROM mem_lateral_err.t2 WHERE t2.a = t1.a) d;

DROP TEMPORARY TABLE mem_lateral_err.t3, mem_lateral_err.t2, mem_lateral_err.t1;

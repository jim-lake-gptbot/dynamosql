CREATE DATABASE IF NOT EXISTS mem_lateral;
CREATE TEMPORARY TABLE mem_lateral.t1 (id INT PRIMARY KEY, a INT, s VARCHAR(10), d DATE, dt DATETIME, dec_val DECIMAL(10,2), n INT);
CREATE TEMPORARY TABLE mem_lateral.t2 (id INT PRIMARY KEY, a INT, x INT, s VARCHAR(10), amt INT);
CREATE TEMPORARY TABLE mem_lateral.t3 (id INT PRIMARY KEY, a INT, label VARCHAR(10));
CREATE TEMPORARY TABLE mem_lateral.t4 (id INT PRIMARY KEY, d DATE, dt DATETIME, dec_val DECIMAL(10,2), s VARCHAR(10), x INT);
INSERT INTO mem_lateral.t1 (id, a, s, d, dt, dec_val, n) VALUES (1, 1, 'a', '2024-01-01', '2024-01-01 10:00:00', 1.50, 100), (2, 2, 'b', '2024-02-01', '2024-02-01 12:30:00', 2.25, NULL), (3, 3, 'c', '2024-03-01', '2024-03-01 00:00:00', 3.00, 300), (4, NULL, NULL, NULL, NULL, NULL, 400);
INSERT INTO mem_lateral.t2 (id, a, x, s, amt) VALUES (1, 1, 10, 'x', 5), (2, 1, 20, 'y', 7), (3, 2, 30, 'x', 9), (4, 2, 40, NULL, 11), (5, 4, 50, 'z', 13), (6, NULL, 60, 'w', 15);
INSERT INTO mem_lateral.t3 (id, a, label) VALUES (1, 1, 'p'), (2, 1, 'q'), (3, 2, 'r');
INSERT INTO mem_lateral.t4 (id, d, dt, dec_val, s, x) VALUES (1, '2024-01-01', '2024-01-01 10:00:00', 1.50, 'a', 100), (2, '2024-02-01', '2024-02-01 12:30:00', 2.25, 'b', 200), (3, '2024-01-01', '2024-01-01 10:00:00', 1.50, 'a', 300), (4, NULL, NULL, NULL, NULL, 400);

-- JOIN LATERAL, LEFT JOIN LATERAL, and comma form
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 RIGHT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2) d ON TRUE ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1, LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1, LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d WHERE t1.id > 1 ORDER BY t1_id, x;

-- Top-N per group with ORDER BY and LIMIT in the inner query
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a ORDER BY t2.x DESC LIMIT 1) d ON TRUE ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a ORDER BY t2.x ASC LIMIT 2) d ON TRUE ORDER BY t1_id, x;

-- Inner aggregates correlated on an outer column
SELECT t1.id AS t1_id, d.total AS total, d.cnt AS cnt FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT SUM(t2.amt) AS total, COUNT(*) AS cnt FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE ORDER BY t1_id;
SELECT t1.id AS t1_id, d.cnt AS cnt FROM mem_lateral.t1 JOIN LATERAL (SELECT COUNT(*) AS cnt FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE ORDER BY t1_id;

-- ON conditions other than TRUE
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON d.x > 15 ORDER BY t1_id, x;
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON d.x > 15 ORDER BY t1_id, x;

-- Chained laterals, each referencing the previous derived table
SELECT t1.id AS t1_id, la.t2_x AS la_x, lb.label AS lb_label FROM mem_lateral.t1, LATERAL (SELECT t2.x AS t2_x, t2.a AS ta FROM mem_lateral.t2 WHERE t2.a = t1.a) la, LATERAL (SELECT t3.label AS label FROM mem_lateral.t3 WHERE t3.a = la.ta) lb ORDER BY t1_id, la_x, lb_label;

-- Lateral referencing two different outer tables
SELECT t1.id AS t1_id, t3.id AS t3_id, d.x AS x FROM mem_lateral.t1 JOIN mem_lateral.t3 ON t3.a = t1.a JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a AND t2.x >= t3.id * 10) d ON TRUE ORDER BY t1_id, t3_id, x;
SELECT t1.id AS t1_id, t3.id AS t3_id, d.x AS x FROM mem_lateral.t1 JOIN mem_lateral.t3 ON t3.a = t1.a LEFT JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a AND t2.x >= t3.id * 10) d ON TRUE ORDER BY t1_id, t3_id, x;

-- Outer column types: INT, VARCHAR, DATE, DATETIME, DECIMAL
SELECT t1.id AS t1_id, t1.d AS outer_d, dd.id AS t4_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.d = t1.d) dd ON TRUE ORDER BY t1_id, t4_id;
SELECT t1.id AS t1_id, t1.dt AS outer_dt, dd.id AS t4_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.dt = t1.dt) dd ON TRUE ORDER BY t1_id, t4_id;
SELECT t1.id AS t1_id, t1.dec_val AS outer_dec, dd.id AS t4_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.dec_val = t1.dec_val) dd ON TRUE ORDER BY t1_id, t4_id;
SELECT t1.id AS t1_id, t1.s AS outer_s, dd.id AS t4_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.s = t1.s) dd ON TRUE ORDER BY t1_id, t4_id;
SELECT t1.id AS t1_id, t1.n AS outer_n, dd.id AS t4_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.x = t1.n) dd ON TRUE ORDER BY t1_id, t4_id;

-- NULL outer values match nothing with =
SELECT t1.id AS t1_id, t1.n AS outer_n, dd.id AS t4_id FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.x = t1.n) dd ON TRUE ORDER BY t1_id, t4_id;
SELECT t1.id AS t1_id, t1.d AS outer_d, dd.id AS t4_id FROM mem_lateral.t1 LEFT JOIN LATERAL (SELECT t4.id AS id FROM mem_lateral.t4 WHERE t4.d = t1.d) dd ON TRUE ORDER BY t1_id, t4_id;

-- Uncorrelated LATERAL matches a plain derived table
SELECT t1.id AS t1_id, d.id AS t2_id FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.id AS id FROM mem_lateral.t2 WHERE t2.x > 25) d ON TRUE ORDER BY t1_id, t2_id;
SELECT t1.id AS t1_id, d.id AS t2_id FROM mem_lateral.t1 JOIN (SELECT t2.id AS id FROM mem_lateral.t2 WHERE t2.x > 25) d ON TRUE ORDER BY t1_id, t2_id;

-- SELECT d.* and SELECT * column naming
SELECT d.* FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.id AS t2_id, t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE ORDER BY d.t2_id;
SELECT * FROM mem_lateral.t3 JOIN LATERAL (SELECT t2.id AS t2_id, t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t3.a) d ON TRUE ORDER BY t3.id, d.t2_id;

-- WHERE on lateral columns in the outer query
SELECT t1.id AS t1_id, d.x AS x FROM mem_lateral.t1 JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = t1.a) d ON TRUE WHERE d.x >= 20 ORDER BY t1_id, x;

-- Outer table alias used in the lateral reference
SELECT p.id AS t1_id, d.x AS x FROM mem_lateral.t1 AS p JOIN LATERAL (SELECT t2.x AS x FROM mem_lateral.t2 WHERE t2.a = p.a) d ON TRUE ORDER BY t1_id, x;

DROP TEMPORARY TABLE mem_lateral.t4, mem_lateral.t3, mem_lateral.t2, mem_lateral.t1;

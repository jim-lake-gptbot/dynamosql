-- Scalar subqueries using IN, NOT IN, EXISTS, NOT EXISTS predicates, valid inputs
CREATE DATABASE IF NOT EXISTS isp_db;
USE isp_db;
CREATE TEMPORARY TABLE isp_src (id INT PRIMARY KEY, v INT, s VARCHAR(20));
CREATE TEMPORARY TABLE isp_filt (id INT PRIMARY KEY);
CREATE TEMPORARY TABLE isp_dst (id INT PRIMARY KEY, v INT, flag INT);
INSERT INTO isp_src (id, v, s) VALUES (1, 3, 'a'), (2, 7, 'b'), (3, 11, 'c');
INSERT INTO isp_filt (id) VALUES (1), (3);
INSERT INTO isp_dst (id, v) VALUES (1, (SELECT COUNT(*) FROM isp_src WHERE id IN (SELECT id FROM isp_filt)));
INSERT INTO isp_dst (id, v) VALUES (2, (SELECT SUM(v) FROM isp_src WHERE EXISTS (SELECT 1 FROM isp_filt WHERE isp_filt.id = 3)));
INSERT INTO isp_dst SET id = 3, v = (SELECT MAX(v) FROM isp_src WHERE s IN ('a', 'c')), flag = (SELECT NOT EXISTS (SELECT 1 FROM isp_filt WHERE id = 2));
INSERT INTO isp_dst (id, v) VALUES (4, (SELECT COUNT(*) FROM isp_src WHERE NOT EXISTS (SELECT 1 FROM isp_filt WHERE isp_filt.id = 99)));
INSERT INTO isp_dst (id, v) VALUES (5, (SELECT COUNT(*) FROM isp_src WHERE id NOT IN (SELECT id FROM isp_filt)));
INSERT INTO isp_dst (id, v) VALUES (6, (SELECT COUNT(*) FROM isp_src WHERE NOT EXISTS (SELECT 1 FROM isp_filt)));
SELECT id, v, flag FROM isp_dst ORDER BY id;
DROP DATABASE isp_db;

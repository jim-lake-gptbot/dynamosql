SELECT id FROM _dynamodb.foo WHERE other = (SELECT other FROM _dynamodb.foo);
SELECT id FROM _dynamodb.foo WHERE other = (SELECT id, other FROM _dynamodb.foo WHERE id = '111');
CREATE DATABASE IF NOT EXISTS sub_mem_err;
CREATE TEMPORARY TABLE sub_mem_err.t (id INT PRIMARY KEY, c INT);
CREATE TEMPORARY TABLE sub_mem_err.u (id INT PRIMARY KEY, c INT);
INSERT INTO sub_mem_err.t (id, c) VALUES (1, 5), (2, 7), (3, 7), (4, NULL);
INSERT INTO sub_mem_err.u (id, c) VALUES (1, 5), (2, 7), (3, 7), (4, NULL);
SELECT id FROM sub_mem_err.t WHERE c = (SELECT c FROM sub_mem_err.u);

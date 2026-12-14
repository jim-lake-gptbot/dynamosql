-- Derived table column alias list width must match the subquery column count
CREATE DATABASE IF NOT EXISTS der_mem_al_err;
CREATE TEMPORARY TABLE der_mem_al_err.t (id INT PRIMARY KEY, c INT, name VARCHAR(20));
INSERT INTO der_mem_al_err.t (id, c, name) VALUES (1, 5, 'Alpha');
SELECT * FROM (SELECT 1, 2) AS bounds(lo);
SELECT * FROM (SELECT id FROM der_mem_al_err.t) AS s(a, b);
SELECT * FROM (SELECT 1, 2) AS bounds(lo, hi, extra);
SELECT s.a FROM (SELECT id, c FROM der_mem_al_err.t) AS s(a, b, c);

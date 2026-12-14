CREATE DATABASE IF NOT EXISTS der_mem_err;
CREATE TEMPORARY TABLE der_mem_err.t (id INT PRIMARY KEY, c INT, name VARCHAR(20));
CREATE TEMPORARY TABLE der_mem_err.u (id INT PRIMARY KEY, c INT, nc INT);
INSERT INTO der_mem_err.t (id, c, name) VALUES (1, 5, 'Alpha'), (2, 7, 'beta'), (3, 7, 'gamma'), (4, NULL, 'delta');
INSERT INTO der_mem_err.u (id, c, nc) VALUES (1, 50, 500), (3, 70, 700);
UPDATE der_mem_err.t t JOIN (SELECT id, nc FROM der_mem_err.u) s ON s.id = t.id SET t.c = s.nc;
UPDATE der_mem_err.t t JOIN (SELECT id FROM der_mem_err.u WHERE nc > 600) s ON s.id = t.id SET t.name = 'matched';
SELECT s.id FROM (SELECT id FROM der_mem_err.t) ORDER BY 1;
SELECT s.id FROM (SELECT id, id FROM der_mem_err.t) s;

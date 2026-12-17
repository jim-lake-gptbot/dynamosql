DROP DATABASE IF EXISTS zz_autotx_toggle_err;
CREATE DATABASE zz_autotx_toggle_err;
USE zz_autotx_toggle_err;
CREATE TEMPORARY TABLE t (id INT PRIMARY KEY, v INT);

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (1, 1);
SET autocommit = 2;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @@autocommit;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (2, 2);
SET autocommit = 'abc';
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @@autocommit;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (3, 3);
SET autocommit = NULL;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @@autocommit;

SET autocommit = 1;
DROP TEMPORARY TABLE IF EXISTS t;
DROP DATABASE zz_autotx_toggle_err;

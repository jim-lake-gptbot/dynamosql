DROP DATABASE IF EXISTS mem_alter_dup_err_db;
CREATE DATABASE mem_alter_dup_err_db;
USE mem_alter_dup_err_db;
CREATE TEMPORARY TABLE dd (id INT PRIMARY KEY, v INT) ENGINE=MEMORY;
INSERT INTO dd VALUES (1, 5), (2, 5);
ALTER TABLE dd ADD UNIQUE uq_v (v);
SHOW CREATE TABLE dd;
SELECT * FROM dd ORDER BY id;
DROP DATABASE mem_alter_dup_err_db;

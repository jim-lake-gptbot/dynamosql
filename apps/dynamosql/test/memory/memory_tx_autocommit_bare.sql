DROP DATABASE IF EXISTS mem_tx_bare;
CREATE DATABASE mem_tx_bare;
USE mem_tx_bare;
CREATE TEMPORARY TABLE tbare (id INT PRIMARY KEY, v INT);

SET autocommit = OFF;
INSERT INTO tbare (id, v) VALUES (1, 10);
ROLLBACK;
SELECT id, v FROM tbare ORDER BY id;
SELECT @@autocommit;

SET autocommit = OFF;
INSERT INTO tbare (id, v) VALUES (2, 20);
SET autocommit = ON;
SELECT id, v FROM tbare ORDER BY id;
ROLLBACK;
SELECT id, v FROM tbare ORDER BY id;

SET autocommit = 0;
INSERT INTO tbare (id, v) VALUES (3, 30);
SET autocommit = On;
ROLLBACK;
SELECT id, v FROM tbare ORDER BY id;

SET autocommit = off;
UPDATE tbare SET v = 99 WHERE id = 2;
SET autocommit = ON;
ROLLBACK;
SELECT id, v FROM tbare ORDER BY id;

SET autocommit = ON;
DROP TEMPORARY TABLE IF EXISTS tbare;
DROP DATABASE mem_tx_bare;

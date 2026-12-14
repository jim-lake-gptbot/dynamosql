CREATE DATABASE IF NOT EXISTS odku_alias_err_test;
USE odku_alias_err_test;
CREATE TEMPORARY TABLE odku_alias_err (id INT PRIMARY KEY, c INT);
INSERT INTO odku_alias_err (id, c) VALUES (1, 1);
INSERT INTO odku_alias_err (id, c) VALUES (1, 5) AS new (a, b) ON DUPLICATE KEY UPDATE c = new.d;
SELECT * FROM odku_alias_err ORDER BY id;
INSERT INTO odku_alias_err (id, c) VALUES (2, 5) AS new (a) ON DUPLICATE KEY UPDATE c = 1;
INSERT INTO odku_alias_err (id, c) VALUES (1, 5) AS new (a, c) ON DUPLICATE KEY UPDATE c = c + 1;
SELECT * FROM odku_alias_err ORDER BY id;

CREATE DATABASE IF NOT EXISTS mem_dec_err_db;
USE mem_dec_err_db;
CREATE TEMPORARY TABLE de (id INT PRIMARY KEY, d5 DECIMAL(5,2), u DECIMAL(16,2) UNSIGNED, w DECIMAL(30,10) UNIQUE);
INSERT INTO de (id, d5, u, w) VALUES (1, 999.994, 1.00, 9007199254740991.0000000000);
-- Out of range for DECIMAL(5,2), in strict mode
INSERT INTO de (id, d5) VALUES (2, 1000.00);
INSERT INTO de (id, d5) VALUES (3, -1000.00);
-- Rounding up to the next integer overflows DECIMAL(5,2)
INSERT INTO de (id, d5) VALUES (4, 999.995);
UPDATE de SET d5 = 999.995 WHERE id = 1;
-- Negative value in an UNSIGNED DECIMAL column
INSERT INTO de (id, u) VALUES (5, -0.01);
-- Too many integer digits for DECIMAL(16,2) UNSIGNED
INSERT INTO de (id, u) VALUES (6, 9999999999999999.00);
-- Duplicate keys: an equal wide value with more trailing zeros collides
INSERT INTO de (id, w) VALUES (7, 9007199254740993.0000000000);
INSERT INTO de (id, w) VALUES (8, 9007199254740993.00000000000000);
INSERT INTO de (id, w) VALUES (9, 9007199254740992.0000000000);
UPDATE de SET w = 9007199254740993.0000000000 WHERE id = 9;
SELECT id, d5, u, w FROM de ORDER BY id;
USE _dynamodb;
DROP DATABASE mem_dec_err_db;

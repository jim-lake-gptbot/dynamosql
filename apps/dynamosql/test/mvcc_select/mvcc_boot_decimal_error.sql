-- Strict out-of-range DECIMAL(30,10) values error identically through every write path
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9355.00 AND 9355.99;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9355.00, '9007199254740993.0000000000');
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9355.10, '9999999999999999999999999999999');
UPDATE mvcc_boot.typed SET dc = '99999999999999999999.99999999999' WHERE id = 9355.00;
UPDATE mvcc_boot.typed SET dc = '100000000000000000000.0000000000' WHERE id = 9355.00;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id = 9355.00;
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9355.00 AND 9355.99;

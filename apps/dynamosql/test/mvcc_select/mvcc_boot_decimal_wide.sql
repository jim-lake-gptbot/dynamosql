-- Wide DECIMAL(30,10) values in mvcc_boot.typed: exact reads, equality, ordering, aggregates and unchanged updates
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9389.99;
INSERT INTO mvcc_boot.typed (id, dc) VALUES (9380.00, '9007199254740993.0000000000'), (9381.00, '9007199254740992.0000000000'), (9382.00, 9007199254740993.0000000000), (9383.00, '-0.0000000001'), (9384.00, NULL);
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9384.00 ORDER BY id;
-- Indexed equality (kn) and a scan that must return the same rows
SELECT id FROM mvcc_boot.typed WHERE dc = 9007199254740993.0000000000 AND id BETWEEN 9380.00 AND 9389.99 ORDER BY id;
SELECT id FROM mvcc_boot.typed WHERE dc + 0 = 9007199254740993 AND id BETWEEN 9380.00 AND 9389.99 ORDER BY id;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9389.99 ORDER BY dc, id;
SELECT CAST(SUM(dc) AS CHAR) AS s, COUNT(dc) AS nd, COUNT(*) AS n FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9389.99;
-- Adjacent change is counted, an equal value with more trailing zeros is not
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000' WHERE id = 9381.00;
SELECT ROW_COUNT() AS affected;
UPDATE mvcc_boot.typed SET dc = '9007199254740993.0000000000000' WHERE id = 9380.00;
SELECT ROW_COUNT() AS affected;
SELECT id, CAST(dc AS CHAR) AS dc_text FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9384.00 ORDER BY id;
-- Leave the scratch range empty for the next run
DELETE FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9389.99;
SELECT COUNT(*) AS n FROM mvcc_boot.typed WHERE id BETWEEN 9380.00 AND 9389.99;

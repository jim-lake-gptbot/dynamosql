USE mvcc_boot;
DELETE FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47870;
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47860, 600, 'u1', 47860, 'e60@x.io', 'a60'), (47861, 601, 'u2', 47861, 'e61@x.io', 'a61');

UPDATE mvcc_boot.indexed SET id = 47861 WHERE id = 47860;
UPDATE mvcc_boot.indexed SET code = code + 1, score = score + 1 WHERE id IN (47860, 47861);
UPDATE mvcc_boot.indexed SET nick = NULL WHERE id = 47860;
UPDATE mvcc_boot.indexed SET tag = 'tagvaluethatistoolongforcolumn' WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47870 ORDER BY id;

DELETE FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47870;

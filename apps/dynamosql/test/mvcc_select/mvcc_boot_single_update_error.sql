USE mvcc_boot;
DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;

INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47860, 600, 'u1', 47860, 'e60@x.io', 'a60'), (47861, 601, 'u2', 47861, 'e61@x.io', 'a61'), (47862, 602, 'u3', NULL, NULL, 'a62'), (47863, 603, 'u4', 47863, 'e63@x.io', 'a63');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47870, 700, 'v1', 47870, 'v70@x.io', 'b70'), (47871, 701, 'v2', 47871, 'v71@x.io', 'b71');
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47880, 'ord', 3), (47881, 'ord2', NULL);

UPDATE mvcc_boot.indexed SET code = 47861 WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET email = 'e61@x.io' WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET code = CASE WHEN id = 47862 THEN 47999 ELSE 47870 END WHERE id IN (47862, 47863);
SELECT id, code FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET code = 47890 WHERE id IN (47870, 47871);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47870 AND id < 47872 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47890 ORDER BY id;
UPDATE mvcc_boot.indexed SET score = NULL WHERE id = 47863;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET tag = 'tagvaluethatistoolongforcol' WHERE id = 47862;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET nick = 'nicknamewaytoolong' WHERE id = 47862;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE mvcc_boot.indexed SET score = 1 WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;

DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;

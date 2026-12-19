USE mvcc_boot;
DELETE FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600;
DELETE FROM mvcc_boot.indexed WHERE id >= 47560 AND id < 47600;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47560, 'mue_a', 1), (47561, 'mue_b', 2), (47562, 'mue_c', 3);
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47570, 490, 'mue', 47570, 'e1@x.io', 'ue1'), (47571, 491, 'mue', 47571, 'e2@x.io', 'ue2');

UPDATE mvcc_boot.orders SET id = 47561 WHERE id = 47560;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.indexed SET code = 47571 WHERE id = 47570;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.indexed SET email = 'e2@x.io' WHERE id = 47570;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.indexed SET code = 47580 WHERE id IN (47570, 47571);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET name = NULL WHERE id = 47560;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET qty = 'abc' WHERE id = 47560;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET id = id + 1 WHERE id >= 47560 AND id < 47563;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600 ORDER BY id;

DELETE FROM mvcc_boot.orders WHERE id >= 47560 AND id < 47600;
DELETE FROM mvcc_boot.indexed WHERE id >= 47560 AND id < 47600;

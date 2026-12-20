USE mvcc_boot;
DELETE FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600;
DELETE FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47500, 'mup_a', 1), (47501, 'mup_b', 2), (47502, 'mup_c', 3);
INSERT INTO mvcc_boot.pair (a, b, c) VALUES (47500, 'p', 1), (47500, 'q', 2), (47501, 'p', 3);
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47530, 480, 'mup', 47530, 'mup1@x.io', 'mn1'), (47531, 481, 'mup', 47531, 'mup2@x.io', 'mn2');

UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.name = 'mup_j', p.c = p.c * 2 WHERE o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

UPDATE IGNORE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.id = 47502 WHERE p.b = 'p' AND o.id >= 47500 AND o.id < 47600;
UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.id = o.id + 60 WHERE p.b = 'p' AND o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.pair SET a = a + 10 WHERE a = 47500 AND b = 'q';
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

UPDATE mvcc_boot.indexed SET id = id + 20 WHERE id = 47530;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47530;
SELECT id FROM mvcc_boot.indexed WHERE email = 'mup1@x.io';
SELECT id FROM mvcc_boot.indexed WHERE nick = 'mn1';
SELECT id FROM mvcc_boot.indexed WHERE score = 480 AND tag = 'mup';

DELETE FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600;
DELETE FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600;

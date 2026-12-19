USE mvcc_boot;
DELETE FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600;
DELETE FROM mvcc_boot.tags WHERE code >= 'mup' AND code < 'muq';
DELETE FROM mvcc_boot.skey WHERE k >= 'mup' AND k < 'muq';
DELETE FROM mvcc_boot.typed WHERE id >= 47500.00 AND id < 47600.00;
DELETE FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.many WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.many WHERE id >= -47600 AND id < -47499;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47500, 'mup_a', 1), (47501, 'mup_b', 2), (47502, 'mup_c', 3);
INSERT INTO mvcc_boot.pair (a, b, c) VALUES (47500, 'p', 1), (47500, 'q', 2), (47501, 'p', 3), (47503, 'q', 4);
INSERT INTO mvcc_boot.tags (code, label) VALUES ('mup1', 'one'), ('mup2', 'two');
INSERT INTO mvcc_boot.skey (k, v) VALUES ('mup1', 'mv1'), ('mup2', 'mv2');
INSERT INTO mvcc_boot.typed (id, dc, db, d, dt, vc) VALUES (47520.00, '1.25', 2.5, '2001-01-01', '2001-01-01 01:00:00.000000', 'mupa'), (47521.50, '2.50', 3.5, '2002-02-02', '2002-02-02 02:00:00.000000', 'mupb');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47530, 480, 'mup', 47530, 'mup1@x.io', 'mn1'), (47531, 480, 'mup', 47531, 'mup2@x.io', 'mn2'), (47532, 481, 'mupb', NULL, NULL, 'mn3'), (47533, 482, NULL, 47533, 'mup4@x.io', 'mn4');
INSERT INTO mvcc_boot.many (id, grp) VALUES (47500, 0), (47501, 1), (47502, 2), (47503, 3), (47504, 4), (47505, 5), (47506, 6), (47507, 0), (47508, 1), (47509, 2), (47510, 3), (47511, 4), (47512, 5), (47513, 6), (47514, 0), (47515, 1), (47516, 2), (47517, 3), (47518, 4), (47519, 5), (47520, 6), (47521, 0), (47522, 1), (47523, 2), (47524, 3), (47525, 4), (47526, 5), (47527, 6), (47528, 0), (47529, 1), (47530, 2), (47531, 3), (47532, 4), (47533, 5), (47534, 6), (47535, 0), (47536, 1), (47537, 2), (47538, 3), (47539, 4), (47540, 5), (47541, 6), (47542, 0), (47543, 1), (47544, 2), (47545, 3), (47546, 4), (47547, 5), (47548, 6), (47549, 0), (47550, 1), (47551, 2), (47552, 3), (47553, 4), (47554, 5), (47555, 6), (47556, 0), (47557, 1), (47558, 2), (47559, 3);

UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.qty = o.qty + 10 WHERE o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.name = 'mup_j', p.c = p.c * 2 WHERE o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

UPDATE mvcc_boot.indexed AS t1 JOIN mvcc_boot.indexed AS t2 ON t1.score = t2.score AND t1.id <> t2.id SET t1.nick = 'mupx' WHERE t1.id >= 47530 AND t1.id < 47600;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET id = id + 50 WHERE id IN (47500, 47502);
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.id = o.id + 60 WHERE p.b = 'p' AND o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

DELETE FROM mvcc_boot.orders WHERE id = 47552;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
UPDATE mvcc_boot.orders SET id = 47552 WHERE id = 47550;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET id = 47553 WHERE id = 47552;
UPDATE mvcc_boot.orders SET id = 47554 WHERE id = 47553;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders SET qty = qty WHERE id = 47561;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.qty = 0 WHERE p.c > 1000 AND o.id >= 47500 AND o.id < 47600;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE IGNORE mvcc_boot.orders SET id = 47561 WHERE id = 47554;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

BEGIN;
UPDATE mvcc_boot.orders SET id = id + 5 WHERE id = 47554;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
ROLLBACK;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
BEGIN;
UPDATE mvcc_boot.orders SET id = id + 5 WHERE id = 47554;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;
COMMIT;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.tags SET code = 'mup9' WHERE code = 'mup1';
SELECT code, label FROM mvcc_boot.tags WHERE code >= 'mup' AND code < 'muq' ORDER BY code;

UPDATE mvcc_boot.skey SET k = 'mup4' WHERE v = 'mv2';
SELECT k, v FROM mvcc_boot.skey WHERE v = 'mv2';
SELECT k, v FROM mvcc_boot.skey WHERE k >= 'mup' AND k < 'muq' ORDER BY k;

UPDATE mvcc_boot.pair SET a = a + 10 WHERE a = 47500 AND b = 'q';
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;
UPDATE mvcc_boot.pair SET a = 47504 WHERE a = 47503 AND b = 'q';
SELECT a, b, c FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600 ORDER BY a, b;

UPDATE mvcc_boot.typed SET id = id + 10 WHERE id >= 47520.00 AND id < 47600.00;
SELECT id, dc, d FROM mvcc_boot.typed WHERE id >= 47500.00 AND id < 47600.00 ORDER BY id;
SELECT id FROM mvcc_boot.typed WHERE dc = '1.25' AND db = 2.5;
SELECT id FROM mvcc_boot.typed WHERE d = '2002-02-02';
SELECT id FROM mvcc_boot.typed WHERE dt = '2001-01-01 01:00:00.000000' AND vc = 'mupa';

UPDATE mvcc_boot.indexed SET id = id + 20 WHERE id = 47530;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE id = 47530;
SELECT id FROM mvcc_boot.indexed WHERE code = 47530;
SELECT id FROM mvcc_boot.indexed WHERE email = 'mup1@x.io';
SELECT id FROM mvcc_boot.indexed WHERE nick = 'mupx' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 480 AND tag = 'mup' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 480 ORDER BY id;

UPDATE mvcc_boot.indexed SET id = 47570, code = 47570 WHERE id = 47550;
SELECT id FROM mvcc_boot.indexed WHERE code = 47530;
SELECT id FROM mvcc_boot.indexed WHERE code = 47570;
SELECT id FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;

DELETE FROM mvcc_boot.indexed WHERE id = 47570;
UPDATE mvcc_boot.indexed SET id = 47570 WHERE id = 47532;
SELECT id FROM mvcc_boot.indexed WHERE tag = 'mupb';
SELECT id FROM mvcc_boot.indexed WHERE nick = 'mn3';
SELECT id FROM mvcc_boot.indexed WHERE score = 481;
SELECT id FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.indexed SET id = 47580, code = 47580, email = 'mup5@x.io', nick = 'mn5', score = 483, tag = 'mupc' WHERE id = 47533;
SELECT id FROM mvcc_boot.indexed WHERE code = 47580;
SELECT id FROM mvcc_boot.indexed WHERE email = 'mup5@x.io';
SELECT id FROM mvcc_boot.indexed WHERE nick = 'mn5';
SELECT id FROM mvcc_boot.indexed WHERE score = 483 AND tag = 'mupc';
SELECT id FROM mvcc_boot.indexed WHERE score = 483;
SELECT id FROM mvcc_boot.indexed WHERE id = 47533;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600 ORDER BY id;

UPDATE mvcc_boot.many SET id = -id WHERE id >= 47500 AND id < 47560;
SELECT id, grp FROM mvcc_boot.many WHERE id <= -47500 AND id > -47560 ORDER BY id;
SELECT id, grp FROM mvcc_boot.many WHERE id >= 47500 AND id < 47600 ORDER BY id;

DELETE FROM mvcc_boot.orders WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.pair WHERE a >= 47500 AND a < 47600;
DELETE FROM mvcc_boot.tags WHERE code >= 'mup' AND code < 'muq';
DELETE FROM mvcc_boot.skey WHERE k >= 'mup' AND k < 'muq';
DELETE FROM mvcc_boot.typed WHERE id >= 47500.00 AND id < 47600.00;
DELETE FROM mvcc_boot.indexed WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.many WHERE id >= 47500 AND id < 47600;
DELETE FROM mvcc_boot.many WHERE id >= -47600 AND id < -47499;

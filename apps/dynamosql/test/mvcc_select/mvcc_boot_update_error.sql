DELETE FROM mvcc_boot.indexed WHERE id = 9730;
DELETE FROM mvcc_boot.indexed WHERE id = 9731;
DELETE FROM mvcc_boot.typed WHERE id = 9800.25;

INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (9730, 90, 'err', 9730, 'e30@x.io', 'ue0');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (9731, 91, 'err', 9731, 'e31@x.io', 'ue1');
INSERT INTO mvcc_boot.typed (id, ti, bi, dc, db, ch, vc, d, t, dt, y) VALUES (9800.25, 1, 100, '1.5', 2.5, 'ab', 'old', '2001-01-01', '01:02:03.000', '2001-01-01 01:02:03.000000', 1901);

UPDATE mvcc_boot.indexed SET code = 100 WHERE id = 9730;
UPDATE mvcc_boot.indexed SET code = 9731 WHERE id = 9730;
UPDATE mvcc_boot.indexed SET email = 'a@x.io' WHERE id = 9730;
UPDATE mvcc_boot.indexed SET email = 'e31@x.io' WHERE id = 9730;
UPDATE mvcc_boot.indexed SET code = 9731, email = 'e31@x.io' WHERE id = 9730;
UPDATE mvcc_boot.indexed SET code = 9731 WHERE id IN (9730, 9731);
UPDATE mvcc_boot.indexed SET code = 9730 WHERE id IN (9730, 9730, 9731);
UPDATE mvcc_boot.indexed SET code = CASE WHEN id = 9730 THEN 9731 ELSE 9730 END WHERE id IN (9730, 9731);
UPDATE mvcc_boot.indexed SET score = 3000000000 WHERE id = 9730;
UPDATE mvcc_boot.indexed SET score = NULL WHERE id = 9730;
UPDATE mvcc_boot.indexed SET nick = 'toolongnickname' WHERE id = 9730;
UPDATE mvcc_boot.typed SET ti = 200 WHERE id = 9800.25;
UPDATE mvcc_boot.typed SET d = '2020-13-45' WHERE id = 9800.25;
SELECT id, d FROM mvcc_boot.typed WHERE id = 9800.25;

SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 9730 AND id < 9740 ORDER BY id;

DELETE FROM mvcc_boot.indexed WHERE id = 9730;
DELETE FROM mvcc_boot.indexed WHERE id = 9731;
DELETE FROM mvcc_boot.typed WHERE id = 9800.25;

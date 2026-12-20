DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 41200 AND 41299;
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (41200, 1, 'e', 1200, 'e1@x.io', 'e1'), (41201, 2, 'e', 1210, 'e2@x.io', 'e2');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (41200, 0, 'e', 1200, 'e1@x.io', 'e1') ON DUPLICATE KEY UPDATE code = 1210;
SELECT id, code FROM mvcc_boot.indexed WHERE id BETWEEN 41200 AND 41299 ORDER BY id;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 41200 AND 41299;

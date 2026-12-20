USE mvcc_boot;
DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47800, 500, 'g00', 47800, 'r47800@x.io', 'k00'), (47801, 501, 'g01', 47801, 'r47801@x.io', 'k01'), (47802, 502, 'g02', 47802, 'r47802@x.io', 'k02'), (47803, 503, 'g03', 47803, 'r47803@x.io', 'k03'), (47804, 504, 'g04', 47804, 'r47804@x.io', 'k04'), (47805, 505, 'g05', 47805, 'r47805@x.io', 'k05'), (47806, 506, 'g06', 47806, 'r47806@x.io', 'k06'), (47807, 507, 'g07', 47807, 'r47807@x.io', 'k07'), (47808, 508, 'g08', 47808, 'r47808@x.io', 'k08'), (47809, 509, 'g09', 47809, 'r47809@x.io', 'k09');
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47880, 'ord', 3);

UPDATE mvcc_boot.orders SET qty = qty + 1, name = CONCAT(name, qty) WHERE id = 47880;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 47880;

UPDATE mvcc_boot.indexed SET score = score + 1000, tag = CONCAT('h', SUBSTRING(tag, 2)), code = code + 100000, email = CONCAT('q', SUBSTRING(email, 2)), nick = CONCAT('m', SUBSTRING(nick, 2)) WHERE id >= 47800 AND id < 47810;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47810 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 1505 AND tag = 'h05';
SELECT id FROM mvcc_boot.indexed WHERE code IN (47805, 147805) ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'q47805@x.io';
SELECT id FROM mvcc_boot.indexed WHERE nick = 'm05';

UPDATE IGNORE mvcc_boot.indexed SET code = 147811 WHERE id IN (47800, 47802);
SELECT id, code FROM mvcc_boot.indexed WHERE id IN (47800, 47801, 47802) ORDER BY id;

UPDATE IGNORE mvcc_boot.indexed SET score = NULL WHERE id = 47803;
SELECT id, score FROM mvcc_boot.indexed WHERE id = 47803;

DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;

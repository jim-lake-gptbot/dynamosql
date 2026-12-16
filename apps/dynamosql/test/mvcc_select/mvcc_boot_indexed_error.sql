DELETE FROM mvcc_boot.indexed WHERE id IN (9050, 9051, 9052);
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email) VALUES (1, 10, 'dup', 9200, 'dup1@x.io');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email) VALUES (9050, 10, 'dup', 100, 'dup2@x.io');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email) VALUES (9051, 10, 'dup', 9201, 'a@x.io');
INSERT INTO mvcc_boot.indexed (id, tag, code, email) VALUES (9052, 'dup', 9202, 'dup3@x.io');
DELETE FROM mvcc_boot.indexed WHERE id IN (9050, 9051, 9052);

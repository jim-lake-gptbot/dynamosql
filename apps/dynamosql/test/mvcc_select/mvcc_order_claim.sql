-- BTREE stream plans declare their real scan order in orderMap even when no order was requested or the request was not honored;
-- a claim only skips the sort when the whole ORDER BY matches it, so mismatched ORDER BYs must still come out MySQL-exact.
-- claim-shaped ORDER BYs omit the id tiebreak because every (score, tag) and code value used here is unique in the range;
-- every other ORDER BY ends on a unique id so MySQL's and DynamoSQL's total order agrees

DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 60600 AND 60699;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 60600 AND 60699;
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (60600, 510, 'banana', 606000, 'oc60600@x.io', 'oc60600'), (60601, 510, 'apple', 606001, 'oc60601@x.io', 'oc60601'), (60602, 510, NULL, NULL, 'oc60602@x.io', 'oc60602'), (60603, 511, 'cherry', 606003, 'oc60603@x.io', 'oc60603'), (60604, 511, 'Apple', 606004, 'oc60604@x.io', 'oc60604'), (60605, 512, 'date', 606005, 'oc60605@x.io', 'oc60605'), (60606, 512, 'eggplant', 606006, 'oc60606@x.io', 'oc60606'), (60607, 513, 'fig', 606007, 'oc60607@x.io', 'oc60607'), (60608, 513, NULL, 606008, 'oc60608@x.io', 'oc60608'), (60609, 514, 'date', 606009, 'oc60609@x.io', 'oc60609');
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (60600, 'oc-a', 4), (60601, 'oc-b', NULL), (60603, 'oc-c', 1), (60604, 'oc-d', 1), (60607, 'oc-e', 9);

SELECT id, score, tag FROM mvcc_boot.indexed WHERE score = 510 AND id BETWEEN 60600 AND 60699 ORDER BY score, tag;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score = 510 AND id BETWEEN 60600 AND 60699 ORDER BY score DESC, tag DESC;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score = 510 AND id BETWEEN 60600 AND 60699 ORDER BY score DESC, tag DESC LIMIT 2;
SELECT id, tag FROM mvcc_boot.indexed WHERE score = 512 AND id BETWEEN 60600 AND 60699 ORDER BY tag;
SELECT id, tag FROM mvcc_boot.indexed WHERE score = 511 AND id BETWEEN 60600 AND 60699 ORDER BY tag, id;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score BETWEEN 510 AND 512 AND id BETWEEN 60600 AND 60699 ORDER BY score, tag;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score BETWEEN 511 AND 514 AND id BETWEEN 60600 AND 60699 ORDER BY score, tag LIMIT 4 OFFSET 2;
SELECT id, code FROM mvcc_boot.indexed WHERE id BETWEEN 60600 AND 60699 ORDER BY code;
SELECT id, code FROM mvcc_boot.indexed WHERE id BETWEEN 60600 AND 60699 ORDER BY code DESC;
SELECT id, code FROM mvcc_boot.indexed WHERE code IS NOT NULL AND id BETWEEN 60600 AND 60699 ORDER BY code;
SELECT id, code FROM mvcc_boot.indexed WHERE code IS NOT NULL AND id BETWEEN 60600 AND 60699 ORDER BY code, id;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60600 AND 60699 ORDER BY score, tag DESC;
SELECT id, qty FROM mvcc_boot.orders WHERE id BETWEEN 60600 AND 60699 ORDER BY qty, id;

DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 60600 AND 60699;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 60600 AND 60699;

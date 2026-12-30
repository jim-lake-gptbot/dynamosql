-- single-source order claims may skip the sort, joined/grouped/windowed walks never may.
-- claim-shaped ORDER BYs omit the id tiebreak because (score, tag) is unique in this data;
-- every other ORDER BY ends on a unique id so MySQL's and DynamoSQL's total order agrees

DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 60400 AND 60499;
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (60400, 500, 'banana', 604000, 'or60400@x.io', 'or60400'), (60401, 500, 'apple', 604001, 'or60401@x.io', 'or60401'), (60402, 500, NULL, NULL, 'or60402@x.io', 'or60402'), (60403, 501, 'cherry', 604003, 'or60403@x.io', 'or60403'), (60404, 501, 'Apple', 604004, 'or60404@x.io', 'or60404'), (60405, 502, 'date', 604005, 'or60405@x.io', 'or60405'), (60406, 502, 'eggplant', NULL, 'or60406@x.io', 'or60406'), (60407, 503, 'fig', 604007, 'or60407@x.io', 'or60407'), (60408, 503, NULL, NULL, 'or60408@x.io', 'or60408'), (60409, 504, 'date', 604009, 'or60409@x.io', 'or60409');
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (60400, 'o-a', 4), (60401, 'o-b', NULL), (60403, 'o-c', 1), (60404, 'o-d', 1), (60407, 'o-e', 9);

SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score, tag;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score >= 500 AND score < 503 AND id BETWEEN 60400 AND 60499 ORDER BY score, tag;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score DESC, tag DESC;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE score >= 500 AND score <= 502 AND id BETWEEN 60400 AND 60499 ORDER BY score DESC, tag DESC;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score, tag LIMIT 4;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score, tag LIMIT 3 OFFSET 5;
SELECT id, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY tag, id;
SELECT id, code FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY code, id;
SELECT id, score, tag FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score, tag DESC;
SELECT id, qty FROM mvcc_boot.orders WHERE id BETWEEN 60400 AND 60499 ORDER BY qty, id;
SELECT DISTINCT score FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score;
SELECT DISTINCT score FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score DESC LIMIT 2;
SELECT score, COUNT(*) AS n FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 GROUP BY score ORDER BY score DESC;
SELECT score, COUNT(*) AS n FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 GROUP BY score HAVING COUNT(*) >= 2 ORDER BY score;
SELECT id, ROW_NUMBER() OVER (ORDER BY score, id) AS rn FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499 ORDER BY score, id LIMIT 5;

SELECT i.id AS iid, i.score AS iscore, o.name AS oname FROM mvcc_boot.indexed i JOIN mvcc_boot.orders o ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i.score, i.tag, i.id;
SELECT i.id AS iid, o.qty AS oq FROM mvcc_boot.indexed i JOIN mvcc_boot.orders o ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY o.qty, i.id;
SELECT i.id AS iid, i.score AS iscore, o.name AS oname FROM mvcc_boot.indexed i LEFT JOIN mvcc_boot.orders o ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i.score, i.tag, i.id;
SELECT i.id AS iid, o.qty AS oq FROM mvcc_boot.indexed i LEFT JOIN mvcc_boot.orders o ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i.score DESC, i.id DESC;
SELECT i.id AS iid, o.qty AS oq FROM mvcc_boot.indexed i LEFT JOIN mvcc_boot.orders o ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY o.qty, i.id;
SELECT i.id AS iid, i2.id AS bid FROM mvcc_boot.indexed i JOIN mvcc_boot.indexed i2 ON i2.tag = i.tag AND i2.id BETWEEN 60400 AND 60499 WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i.score, i.id, i2.id;
SELECT i.id AS iid, i2.tag AS itag FROM mvcc_boot.indexed i LEFT JOIN mvcc_boot.indexed i2 ON i2.tag = i.tag AND i2.id BETWEEN 60400 AND 60499 WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i2.score, i2.id, i.id;
SELECT i.id AS iid, o.name AS oname FROM mvcc_boot.orders o RIGHT JOIN mvcc_boot.indexed i ON o.id = i.id WHERE i.id BETWEEN 60400 AND 60499 ORDER BY i.score, i.tag, i.id;

CREATE TEMPORARY TABLE _dynamodb.tmp_ord (id INT PRIMARY KEY, k INT NOT NULL, txt VARCHAR(10), KEY ko (k, id));
CREATE TEMPORARY TABLE _dynamodb.tmp_ord2 (id INT PRIMARY KEY, v INT);
INSERT INTO _dynamodb.tmp_ord (id, k, txt) VALUES (1, 30, 'c'), (2, 20, 'a'), (3, 20, 'b'), (4, 10, 'd'), (5, 30, 'e'), (6, 10, NULL);
INSERT INTO _dynamodb.tmp_ord2 (id, v) VALUES (1, 100), (3, 300), (5, NULL), (7, 700);
SELECT id, k, txt FROM _dynamodb.tmp_ord ORDER BY k, id;
SELECT id, k FROM _dynamodb.tmp_ord ORDER BY k DESC, id DESC;
SELECT id, k FROM _dynamodb.tmp_ord ORDER BY k, id LIMIT 3;
SELECT id, txt FROM _dynamodb.tmp_ord ORDER BY txt, id;
SELECT a.id AS aid, b.v AS bv FROM _dynamodb.tmp_ord a LEFT JOIN _dynamodb.tmp_ord2 b ON b.id = a.id ORDER BY a.k, a.id;
DROP TABLE _dynamodb.tmp_ord;
DROP TABLE _dynamodb.tmp_ord2;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 60400 AND 60499;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 60400 AND 60499;

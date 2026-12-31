DELETE FROM _dynamodb.foo WHERE id = "111222333";
UPDATE _dynamodb.foo SET comment = '"4 comment"', other = '4' WHERE id = "4";
UPDATE _dynamodb.foo SET comment = '"99 comment with null"', other = null WHERE id = "99";
UPDATE _dynamodb.foo SET comment = '"111 comment"', other = '111' WHERE id = "111";
UPDATE _dynamodb.foo SET comment = '"112 comment"', other = '222' WHERE id = "112";
UPDATE _dynamodb.foo SET comment = '"113 comment"', other = '333' WHERE id = "113";
UPDATE _dynamodb.foo SET comment = '"114 comment with null"', other = null WHERE id = "114";
UPDATE _dynamodb.foo SET comment = '"115 comment dup 222"', other = '222' WHERE id = "115";
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

REPLACE INTO _dynamodb.foo SET id = "111", other = '222', comment = '"111 replace"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
REPLACE INTO _dynamodb.foo SET id = "111222333", other = '1122333', comment = '"111222333 replace"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
REPLACE INTO _dynamodb.foo SET id = "4", comment = '"4 replace"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
REPLACE INTO _dynamodb.foo SET id = "4", comment = null;
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

-- reset
DELETE FROM _dynamodb.foo WHERE id = "111222333";
UPDATE _dynamodb.foo SET comment = '"4 comment"', other = '4' WHERE id = "4";
UPDATE _dynamodb.foo SET comment = '"99 comment with null"', other = null WHERE id = "99";
UPDATE _dynamodb.foo SET comment = '"111 comment"', other = '111' WHERE id = "111";
UPDATE _dynamodb.foo SET comment = '"112 comment"', other = '222' WHERE id = "112";
UPDATE _dynamodb.foo SET comment = '"113 comment"', other = '333' WHERE id = "113";
UPDATE _dynamodb.foo SET comment = '"114 comment with null"', other = null WHERE id = "114";
UPDATE _dynamodb.foo SET comment = '"115 comment dup 222"', other = '222' WHERE id = "115";
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

-- REPLACE ... SELECT: source ORDER BY/LIMIT pick the replaced set, fast paths must not narrow it
DELETE FROM _dynamodb.foo WHERE id IN ("511", "512", "511r", "512r");
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "511", '511', '"r511"';
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "512", '512', '"r512"';
REPLACE INTO _dynamodb.foo (id, other, comment) SELECT CONCAT(id, 'r'), other, comment FROM _dynamodb.foo WHERE id IN ("511", "512") ORDER BY id DESC LIMIT 1;
SELECT id, other FROM _dynamodb.foo WHERE id IN ("511r", "512r") ORDER BY id;
REPLACE INTO _dynamodb.foo (id, other, comment) SELECT id, '999', '"replaced"' FROM _dynamodb.foo WHERE id = "511" ORDER BY id LIMIT 1;
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "511";
REPLACE INTO _dynamodb.foo (id, other, comment) SELECT CONCAT(id, 'r'), other, comment FROM _dynamodb.foo WHERE id IN ("511", "512") ORDER BY id LIMIT 0;
SELECT COUNT(*) AS none FROM _dynamodb.foo WHERE id = "512r";
-- cleanup
DELETE FROM _dynamodb.foo WHERE id IN ("511", "512", "511r", "512r");
SELECT COUNT(*) AS remaining FROM _dynamodb.foo WHERE id IN ("511", "512", "511r", "512r");

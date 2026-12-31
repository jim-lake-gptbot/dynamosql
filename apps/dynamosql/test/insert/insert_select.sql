-- Cleanup first
DELETE FROM _dynamodb.foo WHERE id IN ("comment", "333", "123", "123456", "999", "667", "777");

SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

INSERT INTO _dynamodb.foo (id, other, comment) SELECT "333", '333', '"comment 333"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "123", '999', '"inserted 123"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "999", '999', '"inserted 999"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
INSERT IGNORE INTO _dynamodb.foo (id, other, comment) SELECT "999", '999', '"inserted 999"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;
INSERT IGNORE INTO _dynamodb.foo (id, other, comment) SELECT "111", '999', '"inserted 3333"';
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

-- Removed added rows
DELETE FROM _dynamodb.foo WHERE id = "333";
DELETE FROM _dynamodb.foo WHERE id = "123";
DELETE FROM _dynamodb.foo WHERE id = "123456";
DELETE FROM _dynamodb.foo WHERE id = "999";
DELETE FROM _dynamodb.foo WHERE id = "667";
DELETE FROM _dynamodb.foo WHERE id = "777";
SELECT id, other, comment FROM _dynamodb.foo ORDER BY id;

-- INSERT ... SELECT row selection: source ORDER BY/LIMIT pick the inserted set, fast paths must not narrow it
DELETE FROM _dynamodb.foo WHERE id IN ("411", "412", "413", "411t", "412t", "413t");
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "411", '411', '"src 411"';
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "412", '412', '"src 412"';
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "413", '413', '"src 413"';
INSERT INTO _dynamodb.foo (id, other, comment) SELECT CONCAT(id, 't'), other, comment FROM _dynamodb.foo WHERE id IN ("411", "412", "413") ORDER BY id DESC LIMIT 2;
SELECT ROW_COUNT() AS affected;
SELECT id, other FROM _dynamodb.foo WHERE id IN ("411t", "412t", "413t") ORDER BY id;
INSERT IGNORE INTO _dynamodb.foo (id, other, comment) SELECT CONCAT(id, 't'), other, comment FROM _dynamodb.foo WHERE id IN ("411", "412", "413") ORDER BY other LIMIT 0;
SELECT ROW_COUNT() AS affected;
SELECT COUNT(*) AS none FROM _dynamodb.foo WHERE id IN ("411t", "412t", "413t") AND other = "999";
-- source LIMIT larger than the source set inserts everything
INSERT INTO _dynamodb.foo (id, other, comment) SELECT CONCAT(id, 't'), other, comment FROM _dynamodb.foo WHERE id IN ("411") ORDER BY id LIMIT 2;
SELECT ROW_COUNT() AS affected;
SELECT id, other FROM _dynamodb.foo WHERE id IN ("411t", "412t", "413t") ORDER BY id;
-- cleanup
DELETE FROM _dynamodb.foo WHERE id IN ("411", "412", "413", "411t", "412t", "413t");
SELECT COUNT(*) AS remaining FROM _dynamodb.foo WHERE id IN ("411", "412", "413", "411t", "412t", "413t");

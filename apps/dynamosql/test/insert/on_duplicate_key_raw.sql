-- Raw engine: _dynamodb.foo (id varchar primary key, other JSON, comment JSON)
DELETE FROM _dynamodb.foo WHERE id LIKE "odku_%";
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_1", '1', '"first"') ON DUPLICATE KEY UPDATE other = other;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_1", '5', '"second"') ON DUPLICATE KEY UPDATE other = other;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_1", '5', '"third"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_2", '20', '"two"'), ("odku_1", '100', '"again"'), ("odku_3", '30', '"three"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_2", '1', '"a"'), ("odku_2", '2', '"b"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_3", NULL, NULL) ON DUPLICATE KEY UPDATE comment = NULL;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_3", '2', '"back"') ON DUPLICATE KEY UPDATE comment = VALUES(comment), other = VALUES(other);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_4", '4', '"four"') ON DUPLICATE KEY UPDATE other = VALUES(other);
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "odku_5", '50', '"fifty"' ON DUPLICATE KEY UPDATE other = VALUES(other);
INSERT INTO _dynamodb.foo (id, other, comment) SELECT "odku_5", '50', '"fifty"' ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo SET id = "odku_5", other = '7', comment = '"set"' ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id LIKE "odku_%";
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;

-- Same-row duplicates with literal values
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_b", '7', '"k"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_b", '7', '"k2"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_b", '7', '"k2"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_d", '5', '"x"') ON DUPLICATE KEY UPDATE other = '5';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_d", '5', '"y"') ON DUPLICATE KEY UPDATE other = '5';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_g", '1', '"a"'), ("odku_h", '1', '"b"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_g", '1', '"a"'), ("odku_h", '1', '"b"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_r", '1', '"a"'), ("odku_r", '1', '"b"') ON DUPLICATE KEY UPDATE comment = VALUES(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;

-- Batch with a mix of new and existing rows
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_i", '1', '"x"') ON DUPLICATE KEY UPDATE other = other;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_j", '1', '"a"'), ("odku_i", '1', '"z"') ON DUPLICATE KEY UPDATE comment = '"changed"';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_k", '9', '"a"') ON DUPLICATE KEY UPDATE other = '11', comment = '"b"';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;

-- Chained ODKU not expressible as native atomic updates: a later item reads the earlier item's new value
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_m", '1', '"a"'), ("odku_n", '2', '"b"') ON DUPLICATE KEY UPDATE other = VALUES(other), comment = VALUES(comment);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_m", '9', '"n"'), ("odku_n", '9', '"m"') ON DUPLICATE KEY UPDATE other = JSON_ARRAY(other), comment = other;
SELECT id, other, comment FROM _dynamodb.foo WHERE id IN ("odku_m", "odku_n") ORDER BY id;
-- ODKU double assignment to the same column: the second item reads the first item's new value
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_m", '9', '"x"') ON DUPLICATE KEY UPDATE comment = JSON_ARRAY(other), comment = JSON_ARRAY(comment);
SELECT id, other, comment FROM _dynamodb.foo WHERE id IN ("odku_m", "odku_n") ORDER BY id;

-- RMW fallback: a repeated key in the batch forces read-modify-write
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p1", '1', '"x"'), ("odku_p1", '5', '"q"') ON DUPLICATE KEY UPDATE other = other, comment = comment;
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "odku_p1";
-- change then reversal within one input: net zero, row keeps its stored values
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p2", '"x"', '1');
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p2", '"z"', '9') ON DUPLICATE KEY UPDATE other = comment, other = CONCAT('"', 'x', '"');
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "odku_p2";
-- mixed changed and unchanged attributes: other becomes [1], comment stays 'x'
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p3", '1', '"x"');
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p3", '9', '"n"') ON DUPLICATE KEY UPDATE other = JSON_ARRAY(other), comment = comment;
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "odku_p3";
-- repeated keys, later input a no-op: the earlier change survives
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p4", '1', '"x"');
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p4", '7', '"a"'), ("odku_p4", '7', '"b"') ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "odku_p4";
-- repeated keys, later input a reversal: final state is the last net result
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p5", '1', '"x"');
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("odku_p5", '7', '"a"'), ("odku_p5", '1', '"b"') ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, other, comment FROM _dynamodb.foo WHERE id = "odku_p5";

DELETE FROM _dynamodb.foo WHERE id LIKE "odku_%";
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE "odku_%" ORDER BY id;

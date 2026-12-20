-- Raw engine: _dynamodb.foo (id varchar primary key, other JSON, comment JSON)
DELETE FROM _dynamodb.foo WHERE id LIKE "rawjsonenc_%";

INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_1", '{"b": true, "f": false}', NULL);
SELECT id, JSON_TYPE(other->'$.b') AS b_type, JSON_TYPE(other->'$.f') AS f_type, other->'$.b' AS b_val, other->'$.f' AS f_val FROM _dynamodb.foo WHERE id = "rawjsonenc_1";

INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_2", '{"it''s": 1}', NULL);
SELECT id, other->'$."it''s"' AS quoted_key_val FROM _dynamodb.foo WHERE id = "rawjsonenc_2";

INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_3", '{"b": true}', NULL) ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, JSON_TYPE(other->'$.b') AS b_type, other->'$.b' AS b_val FROM _dynamodb.foo WHERE id = "rawjsonenc_3";
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_3", '{"b": false, "f": true}', NULL) ON DUPLICATE KEY UPDATE other = VALUES(other);
SELECT id, JSON_TYPE(other->'$.b') AS b_type, other->'$.b' AS b_val, JSON_TYPE(other->'$.f') AS f_type, other->'$.f' AS f_val FROM _dynamodb.foo WHERE id = "rawjsonenc_3";

REPLACE INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_4", '{"b":true,"f":false,"z":0,"e":"","n":null}', NULL);
SELECT id, JSON_TYPE(other->'$.b') AS b_type, other->'$.b' AS b_val, JSON_TYPE(other->'$.f') AS f_type, other->'$.f' AS f_val, JSON_TYPE(other->'$.z') AS z_type, other->'$.z' AS z_val, JSON_TYPE(other->'$.e') AS e_type, other->'$.e' AS e_val, JSON_TYPE(other->'$.n') AS n_type FROM _dynamodb.foo WHERE id = "rawjsonenc_4";

INSERT INTO _dynamodb.foo (id, other, comment) VALUES ("rawjsonenc_5", CAST('true' AS JSON), NULL);
SELECT id, JSON_TYPE(other) AS doc_type FROM _dynamodb.foo WHERE id = "rawjsonenc_5";

DELETE FROM _dynamodb.foo WHERE id LIKE "rawjsonenc_%";

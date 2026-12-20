DELETE FROM _dynamodb.foo WHERE id LIKE 'nue\\_%';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES
  ('nue_root_remove', '{"a": 1}', NULL),
  ('nue_wild_set', '{"a": 1}', NULL),
  ('nue_bad_path', '{"a": 1}', NULL),
  ('nue_bad_path_remove', '{"a": 1}', NULL),
  ('nue_wild_remove', '{"a": 1}', NULL),
  ('nue_star_set', '[1, 2]', NULL),
  ('nue_last_app', '[1, 2]', NULL),
  ('nue_range_remove', '[1, 2, 3]', NULL),
  ('nue_neg_idx', '[1, 2]', NULL),
  ('nue_ok_after', '{"a": 1}', NULL)
;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nue\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$') WHERE id = 'nue_root_remove';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.*', 1) WHERE id = 'nue_wild_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.', 1) WHERE id = 'nue_bad_path';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.') WHERE id = 'nue_bad_path_remove';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.*') WHERE id = 'nue_wild_remove';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$**.a', 1) WHERE id = 'nue_star_set';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$[*]', 1) WHERE id = 'nue_last_app';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[1 to 2]') WHERE id = 'nue_range_remove';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$[-1]', 1) WHERE id = 'nue_neg_idx';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 2) WHERE id = 'nue_ok_after';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nue\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id LIKE 'nue\\_%';

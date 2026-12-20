DELETE FROM _dynamodb.foo WHERE id LIKE 'nu\\_%';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES
  ('nu_set_exist', '{"a": 1}', NULL),
  ('nu_set_new', '{"a": 1}', NULL),
  ('nu_set_nested', '{"a": {"b": 1}}', NULL),
  ('nu_set_idx', '{"a": [1, 2, 3]}', NULL),
  ('nu_set_idx_past', '{"a": [1, 2, 3]}', NULL),
  ('nu_set_root', '{"a": 1}', NULL),
  ('nu_set_multi', '{"a": 1, "b": 2}', NULL),
  ('nu_set_multi_idx', '{"a": [1, 2], "b": 2}', NULL),
  ('nu_set_str5', '{"a": 1}', NULL),
  ('nu_set_num', '{"a": 1}', NULL),
  ('nu_set_true', '{"a": 1}', NULL),
  ('nu_set_false', '{"a": 1}', NULL),
  ('nu_set_null', '{"a": 1}', NULL),
  ('nu_set_obj_const', '{"a": 1}', NULL),
  ('nu_set_arr_const', '{"a": 1}', NULL),
  ('nu_set_col_null', NULL, NULL),
  ('nu_set_scalar', '5', NULL),
  ('nu_set_missing_parent', '{"a": 1}', NULL),
  ('nu_key_set', '{}', NULL),
  ('nu_rm_key', '{"a": 1, "b": 2}', NULL),
  ('nu_rm_idx', '[1, 2, 3]', NULL),
  ('nu_rm_missing_key', '{"a": 1}', NULL),
  ('nu_rm_missing_idx', '[1, 2]', NULL),
  ('nu_rm_multi', '{"a": 1, "b": 2, "c": 3}', NULL),
  ('nu_rm_nested', '{"a": {"b": 1, "c": 2}}', NULL),
  ('nu_rm_special', '{"a.b": 1, "a b": 2, "from x": 4, "123": 5}', NULL),
  ('nu_app_root', '[1, 2]', NULL),
  ('nu_app_nested', '{"a": [1, [2]]}', NULL),
  ('nu_app_obj', '{"a": 1}', NULL),
  ('nu_app_scalar', '5', NULL),
  ('nu_app_col_null', NULL, NULL),
  ('nu_app_pairs', '[1]', NULL),
  ('nu_app_missing', '{"a": [1]}', NULL),
  ('nu_app_text', '[]', NULL),
  ('nu_plain_obj', '{"old": 1}', NULL),
  ('nu_plain_arr', '{"old": 1}', NULL),
  ('nu_plain_str', '{"old": 1}', NULL),
  ('nu_plain_num', '{"old": 1}', NULL),
  ('nu_plain_null', '{"old": 1}', NULL),
  ('nu_plain_two', '{"old": 1}', NULL),
  ('nu_mixed', '{"a": 1}', NULL),
  ('nu_expr', '{"a": 1}', NULL),
  ('nu_nonstatic', '{"a": 1}', '"x"'),
  ('nu_ins', '{"a": 1}', NULL),
  ('nu_rep', '{"a": 1}', NULL),
  ('nu_arrins', '[1, 2]', NULL),
  ('nu_path_last', '[1, 2, 3]', NULL),
  ('nu_cond', '{"a": 1}', '"x"'),
  ('nu_cond_null', '{"a": 1}', NULL),
  ('nu_m1', '{"a": 1}', NULL),
  ('nu_m2', '{"a": 1}', NULL),
  ('nu_ign', '{"a": 1}', NULL),
  ('nu_keychg', '{"a": 1}', NULL),
  ('nu_dupsrc', '{"a": 1}', NULL),
  ('nu_ord_1', '{"n": 1}', NULL),
  ('nu_ord_2', '{"n": 1}', NULL)
;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 2) WHERE id = 'nu_set_exist';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.z', 2) WHERE id = 'nu_set_new';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a.b', 9) WHERE id = 'nu_set_nested';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a[1]', 20) WHERE id = 'nu_set_idx';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a[5]', 20) WHERE id = 'nu_set_idx_past';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$', 7) WHERE id = 'nu_set_root';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 10, '$.c', 30) WHERE id = 'nu_set_multi';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a[0]', 10, '$.b', 30) WHERE id = 'nu_set_multi_idx';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.s', '5') WHERE id = 'nu_set_str5';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n', 42) WHERE id = 'nu_set_num';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.t', true) WHERE id = 'nu_set_true';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.f', false) WHERE id = 'nu_set_false';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.x', null) WHERE id = 'nu_set_null';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.o', CAST('{"f": false, "z": 0, "e": ""}' AS JSON)) WHERE id = 'nu_set_obj_const';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.arr', CAST('[1, "a"]' AS JSON)) WHERE id = 'nu_set_arr_const';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 1) WHERE id = 'nu_set_col_null';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 1) WHERE id = 'nu_set_scalar';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a.b.c', 1) WHERE id = 'nu_set_missing_parent';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."a.b"', 1) WHERE id = 'nu_key_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."a b"', 2) WHERE id = 'nu_key_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."it''s"', 3) WHERE id = 'nu_key_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."from x"', 4) WHERE id = 'nu_key_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."123"', 5) WHERE id = 'nu_key_set';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$."a.b"') WHERE id = 'nu_rm_special';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$."123"', '$."a b"') WHERE id = 'nu_rm_special';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.a') WHERE id = 'nu_rm_key';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[1]') WHERE id = 'nu_rm_idx';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.zz') WHERE id = 'nu_rm_missing_key';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[9]') WHERE id = 'nu_rm_missing_idx';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.a', '$.c') WHERE id = 'nu_rm_multi';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.a.b') WHERE id = 'nu_rm_nested';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 3) WHERE id = 'nu_app_root';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$.a[1]', 3) WHERE id = 'nu_app_nested';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 'x') WHERE id = 'nu_app_obj';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 6) WHERE id = 'nu_app_scalar';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 1) WHERE id = 'nu_app_col_null';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 'a', '$', 'b') WHERE id = 'nu_app_pairs';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$.b', 2) WHERE id = 'nu_app_missing';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 'text') WHERE id = 'nu_app_text';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = '{"x": [1, {"y": null}]}' WHERE id = 'nu_plain_obj';
UPDATE _dynamodb.foo SET other = '[1, "two", 3.5]' WHERE id = 'nu_plain_arr';
UPDATE _dynamodb.foo SET other = '"str"' WHERE id = 'nu_plain_str';
UPDATE _dynamodb.foo SET other = '42' WHERE id = 'nu_plain_num';
UPDATE _dynamodb.foo SET other = NULL WHERE id = 'nu_plain_null';
UPDATE _dynamodb.foo SET other = '{"q": 1}', comment = '"c"' WHERE id = 'nu_plain_two';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 1), comment = '"text"' WHERE id = 'nu_mixed';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 1 + 1) WHERE id = 'nu_expr';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.b', JSON_OBJECT('k', 1)) WHERE id = 'nu_expr';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', comment) WHERE id = 'nu_nonstatic';
UPDATE _dynamodb.foo SET other = JSON_INSERT(other, '$.a', 9, '$.b', 2) WHERE id = 'nu_ins';
UPDATE _dynamodb.foo SET other = JSON_REPLACE(other, '$.a', 9, '$.b', 2) WHERE id = 'nu_rep';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_INSERT(other, '$[0]', 0) WHERE id = 'nu_arrins';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$[last]', 9) WHERE id = 'nu_path_last';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[last]') WHERE id = 'nu_path_last';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit1', 1) WHERE id = 'nu_cond' AND comment = '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit2', 1) WHERE id = 'nu_cond' AND comment = '"y"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit3', 1) WHERE id = 'nu_cond' AND comment <> '"y"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit4', 1) WHERE id = 'nu_cond' AND comment <> '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit5', 1) WHERE id = 'nu_cond' AND comment != '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit6', 1) WHERE id = 'nu_cond' AND comment > '"a"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit7', 1) WHERE id = 'nu_cond' AND comment < '"a"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit8', 1) WHERE id = 'nu_cond' AND id BETWEEN 'nu_a' AND 'nu_z';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit9', 1) WHERE id = 'nu_cond' AND comment NOT BETWEEN '"a"' AND '"w"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit10', 1) WHERE id = 'nu_cond' AND comment IN ('"x"', '"q"');
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit11', 1) WHERE id = 'nu_cond' AND comment NOT IN ('"x"', '"z"');
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit12', 1) WHERE id = 'nu_cond' AND comment IS NULL;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit13', 1) WHERE id = 'nu_cond' AND comment IS NOT NULL;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit14', 1) WHERE id = 'nu_cond' AND (comment = '"y"' OR comment = '"x"');
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit15', 1) WHERE id = 'nu_cond' AND (comment = '"y"' OR comment IS NULL);
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit16', 1) WHERE id = 'nu_cond' AND comment <=> '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit17', 1) WHERE id = 'nu_cond' AND comment LIKE '%y%';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit18', 1) WHERE id = 'nu_cond' AND comment LIKE '%x%';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit19', 1) WHERE id = 'nu_cond' AND CHAR_LENGTH(id) = 7;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit20', 1) WHERE id = 'nu_cond' AND other <> comment;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit21', 1) WHERE id = 'nu_cond' AND 1 = 0;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit22', 1) WHERE id = 'nu_cond' AND 1 = 1;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.hit23', 1) WHERE id = 'nu_cond' AND (comment = '"x"' OR comment = '"y"') AND other <> 1;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n1', 1) WHERE id = 'nu_cond_null' AND comment IS NULL;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n2', 1) WHERE id = 'nu_cond_null' AND comment IS NOT NULL;
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n3', 1) WHERE id = 'nu_cond_null' AND comment <> '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n4', 1) WHERE id = 'nu_cond_null' AND comment = '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n5', 1) WHERE id = 'nu_cond_null' AND comment NOT IN ('"x"');
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.n6', 1) WHERE id = 'nu_cond_null' AND comment <=> NULL;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.multi', 1) WHERE id = 'nu_m1' OR id = 'nu_m2';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.multi2', 1) WHERE id IN ('nu_m1', 'nu_m2');
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.nokey', 1) WHERE id LIKE 'nu\\_%' AND comment = '"x"';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.ord', 1) WHERE id LIKE 'nu\\_ord\\_%' ORDER BY id LIMIT 1;
UPDATE IGNORE _dynamodb.foo SET other = JSON_SET(other, '$.a', 5) WHERE id = 'nu_ign';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', 1) WHERE id = 'nu_no_such_row';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nu\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id LIKE 'nu\\_%';

DELETE FROM _dynamodb.foo WHERE id = 'ra_inc';
DELETE FROM _dynamodb.foo WHERE id = 'ra_neg';
DELETE FROM _dynamodb.foo WHERE id = 'ra_dec';
DELETE FROM _dynamodb.foo WHERE id = 'ra_big';
DELETE FROM _dynamodb.foo WHERE id = 'ra_two';
DELETE FROM _dynamodb.foo WHERE id = 'ra_mix';
DELETE FROM _dynamodb.foo WHERE id = 'ra_str';
DELETE FROM _dynamodb.foo WHERE id = 'ra_null';
DELETE FROM _dynamodb.foo WHERE id = 'ra_missing';
DELETE FROM _dynamodb.foo WHERE id = 'ra_noother';
DELETE FROM _dynamodb.foo WHERE id = 'ra_nest';
DELETE FROM _dynamodb.foo WHERE id = 'ra_nullarr';
DELETE FROM _dynamodb.foo WHERE id = 'ra_scalar';
DELETE FROM _dynamodb.foo WHERE id = 'ra_arr';
DELETE FROM _dynamodb.foo WHERE id = 'ra_set';
DELETE FROM _dynamodb.foo WHERE id = 'ra_remove';
DELETE FROM _dynamodb.foo WHERE id = 'ra_multi';
DELETE FROM _dynamodb.foo WHERE id = 'ra_obj';
DELETE FROM _dynamodb.foo WHERE id = 'ra_cond';
DELETE FROM _dynamodb.foo WHERE id = 'ra_bool';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_bool', TRUE, 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_inc', 5, 10);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_neg', -3, 2);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_dec', 0.1, 0);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_big', 1, NULL);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_two', 1, 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_mix', 1, '{}');
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_str', '"abc"', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_null', NULL, 1);
INSERT INTO _dynamodb.foo (id, comment) VALUES ('ra_missing', 7);
INSERT INTO _dynamodb.foo (id, comment) VALUES ('ra_noother', 7);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_nest', '{"list": [1, [2]]}', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_nullarr', NULL, 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_scalar', 5, 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_arr', '[1, 2]', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_set', '{}', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_remove', '[10, 20, 30, 40]', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_multi', '{"a": 1, "b": 2, "c": 3}', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_obj', '{"a": 1}', 1);
INSERT INTO _dynamodb.foo (id, other, comment) VALUES ('ra_cond', 1, 5);

UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_inc';
SELECT other = 6 AS assert_inc FROM _dynamodb.foo WHERE id = 'ra_inc';
UPDATE _dynamodb.foo SET other = 3 + other WHERE id = 'ra_inc';
SELECT other = 9 AS assert_inc_left FROM _dynamodb.foo WHERE id = 'ra_inc';
UPDATE _dynamodb.foo SET other = other - 2 WHERE id = 'ra_neg';
SELECT other = -5 AS assert_minus FROM _dynamodb.foo WHERE id = 'ra_neg';
UPDATE _dynamodb.foo SET other = other + 0 WHERE id = 'ra_neg';
SELECT other = -5 AS assert_zero_step FROM _dynamodb.foo WHERE id = 'ra_neg';
UPDATE _dynamodb.foo SET other = other + 0.2 WHERE id = 'ra_dec';
SELECT other = 0.3 AS assert_decimal FROM _dynamodb.foo WHERE id = 'ra_dec';

UPDATE _dynamodb.foo SET other = other + 1, comment = comment + 2 WHERE id = 'ra_two';
SELECT other = 2 AS assert_two_other, comment = 3 AS assert_two_comment FROM _dynamodb.foo WHERE id = 'ra_two';
UPDATE _dynamodb.foo SET other = other + comment WHERE id = 'ra_two';
SELECT other = 5 AS assert_plus_column, comment = 3 AS assert_comment_kept FROM _dynamodb.foo WHERE id = 'ra_two';
UPDATE _dynamodb.foo SET other = _dynamodb.foo.other + 1 WHERE id = 'ra_two';
SELECT other = 6 AS assert_qualified FROM _dynamodb.foo WHERE id = 'ra_two';

UPDATE _dynamodb.foo SET other = other + 1, comment = JSON_SET(comment, '$.k', 'v') WHERE id = 'ra_mix';
SELECT other = 2 AS assert_mix_other, JSON_UNQUOTE(JSON_EXTRACT(comment, '$.k')) = 'v' AS assert_mix_comment FROM _dynamodb.foo WHERE id = 'ra_mix';

UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_str';
SELECT other = 1 AS assert_string_fallback FROM _dynamodb.foo WHERE id = 'ra_str';
UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_null';
SELECT other IS NULL AS assert_null_fallback FROM _dynamodb.foo WHERE id = 'ra_null';
UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_missing';
SELECT other IS NULL AS assert_missing_fallback, comment = 7 AS assert_missing_comment FROM _dynamodb.foo WHERE id = 'ra_missing';

UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_inc';
UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_bool';
SELECT other = 2 AS assert_bool_fallback FROM _dynamodb.foo WHERE id = 'ra_bool';
UPDATE _dynamodb.foo SET other = other * 2 WHERE id = 'ra_neg';
SELECT other = -10 AS assert_multiply FROM _dynamodb.foo WHERE id = 'ra_neg';

UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 3) WHERE id = 'ra_arr';
SELECT JSON_LENGTH(other) = 3 AS assert_root_len, JSON_EXTRACT(other, '$[2]') = 3 AS assert_root_val FROM _dynamodb.foo WHERE id = 'ra_arr';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$[9]', 'end') WHERE id = 'ra_arr';
SELECT JSON_LENGTH(other) = 4 AS assert_index_past_end, JSON_UNQUOTE(JSON_EXTRACT(other, '$[3]')) = 'end' AS assert_index_past_end_val FROM _dynamodb.foo WHERE id = 'ra_arr';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_INSERT(other, '$[0]', 0) WHERE id = 'ra_arr';
SELECT JSON_LENGTH(other) = 5 AS assert_array_insert, JSON_EXTRACT(other, '$[0]') = 0 AS assert_array_insert_val FROM _dynamodb.foo WHERE id = 'ra_arr';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$[0]', 'x', '$[1]', 'y') WHERE id = 'ra_arr';
SELECT JSON_UNQUOTE(JSON_EXTRACT(other, '$[0]')) = 'x' AS assert_multi_index_a, JSON_UNQUOTE(JSON_EXTRACT(other, '$[1]')) = 'y' AS assert_multi_index_b FROM _dynamodb.foo WHERE id = 'ra_arr';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$[last]', 'L') WHERE id = 'ra_arr';
SELECT JSON_UNQUOTE(JSON_EXTRACT(other, '$[4]')) = 'L' AS assert_last FROM _dynamodb.foo WHERE id = 'ra_arr';

UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$.list[1]', 5) WHERE id = 'ra_nest';
SELECT JSON_LENGTH(other, '$.list[1]') = 2 AS assert_nested_len, JSON_EXTRACT(other, '$.list[1][1]') = 5 AS assert_nested_val FROM _dynamodb.foo WHERE id = 'ra_nest';

UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 1) WHERE id = 'ra_missing';
SELECT other IS NULL AS assert_append_missing FROM _dynamodb.foo WHERE id = 'ra_missing';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 1) WHERE id = 'ra_noother';
SELECT other IS NULL AS assert_append_no_column FROM _dynamodb.foo WHERE id = 'ra_noother';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 1) WHERE id = 'ra_nullarr';
SELECT other IS NULL AS assert_append_null FROM _dynamodb.foo WHERE id = 'ra_nullarr';
UPDATE _dynamodb.foo SET other = JSON_ARRAY_APPEND(other, '$', 9) WHERE id = 'ra_scalar';
SELECT JSON_LENGTH(other) = 2 AS assert_append_scalar, JSON_EXTRACT(other, '$[1]') = 9 AS assert_append_scalar_val FROM _dynamodb.foo WHERE id = 'ra_scalar';
UPDATE _dynamodb.foo SET other = JSON_ARRAY(1, 2) WHERE id = 'ra_nullarr';
SELECT JSON_LENGTH(other) = 2 AS assert_set_expression FROM _dynamodb.foo WHERE id = 'ra_nullarr';

UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.a', '5') WHERE id = 'ra_set';
SELECT JSON_TYPE(JSON_EXTRACT(other, '$.a')) = 'STRING' AS assert_string_type, JSON_UNQUOTE(JSON_EXTRACT(other, '$.a')) = '5' AS assert_string_value FROM _dynamodb.foo WHERE id = 'ra_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.b', FALSE) WHERE id = 'ra_set';
SELECT JSON_TYPE(JSON_EXTRACT(other, '$.b')) = 'BOOLEAN' AS assert_false_type, JSON_UNQUOTE(JSON_EXTRACT(other, '$.b')) = 'false' AS assert_false_value FROM _dynamodb.foo WHERE id = 'ra_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.c', 0, '$.d', '') WHERE id = 'ra_set';
SELECT JSON_TYPE(JSON_EXTRACT(other, '$.c')) = 'INTEGER' AS assert_zero_type, JSON_EXTRACT(other, '$.c') = 0 AS assert_zero_value, JSON_TYPE(JSON_EXTRACT(other, '$.d')) = 'STRING' AS assert_empty_type, JSON_UNQUOTE(JSON_EXTRACT(other, '$.d')) = '' AS assert_empty_value FROM _dynamodb.foo WHERE id = 'ra_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.e', JSON_ARRAY(1, 2)) WHERE id = 'ra_set';
SELECT JSON_LENGTH(other, '$.e') = 2 AS assert_nested_array FROM _dynamodb.foo WHERE id = 'ra_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$.u', 'héllo "q" ✓') WHERE id = 'ra_set';
SELECT JSON_UNQUOTE(JSON_EXTRACT(other, '$.u')) = 'héllo "q" ✓' AS assert_unicode FROM _dynamodb.foo WHERE id = 'ra_set';
UPDATE _dynamodb.foo SET other = JSON_SET(other, '$."a.b"', 1, '$."from x"', 2, '$."update y"', 3, '$."123"', 4, '$."it''s"', 5, '$."ключ"', 6) WHERE id = 'ra_set';
SELECT JSON_EXTRACT(other, '$."a.b"') = 1 AS assert_key_dot, JSON_EXTRACT(other, '$."from x"') = 2 AS assert_key_space, JSON_EXTRACT(other, '$."update y"') = 3 AS assert_key_keyword, JSON_EXTRACT(other, '$."123"') = 4 AS assert_key_digits, JSON_EXTRACT(other, '$."it''s"') = 5 AS assert_key_apostrophe, JSON_EXTRACT(other, '$."ключ"') = 6 AS assert_key_unicode FROM _dynamodb.foo WHERE id = 'ra_set';

UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[3]') WHERE id = 'ra_remove';
SELECT JSON_LENGTH(other) = 3 AS assert_remove_last FROM _dynamodb.foo WHERE id = 'ra_remove';
UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$[1]') WHERE id = 'ra_remove';
SELECT JSON_LENGTH(other) = 2 AS assert_remove_middle_len, JSON_EXTRACT(other, '$[1]') = 30 AS assert_remove_shift FROM _dynamodb.foo WHERE id = 'ra_remove';

UPDATE _dynamodb.foo SET other = JSON_REMOVE(other, '$.a', '$.b') WHERE id = 'ra_multi';
SELECT JSON_LENGTH(other) = 1 AS assert_remove_multi_len, JSON_EXTRACT(other, '$.c') = 3 AS assert_remove_multi_kept FROM _dynamodb.foo WHERE id = 'ra_multi';

UPDATE _dynamodb.foo SET other = JSON_INSERT(other, '$.a', 100, '$.d', 4) WHERE id = 'ra_obj';
SELECT JSON_EXTRACT(other, '$.a') = 1 AS assert_insert_existing, JSON_EXTRACT(other, '$.d') = 4 AS assert_insert_new FROM _dynamodb.foo WHERE id = 'ra_obj';
UPDATE _dynamodb.foo SET other = JSON_REPLACE(other, '$.a', 7, '$.z', 9) WHERE id = 'ra_obj';
SELECT JSON_EXTRACT(other, '$.a') = 7 AS assert_replace_existing, JSON_EXTRACT(other, '$.z') IS NULL AS assert_replace_missing, JSON_EXTRACT(other, '$.d') = 4 AS assert_replace_kept FROM _dynamodb.foo WHERE id = 'ra_obj';

UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_cond' AND comment = 5;
SELECT other = 2 AS assert_cond_true FROM _dynamodb.foo WHERE id = 'ra_cond';
UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_cond' AND comment = 6;
SELECT other = 2 AS assert_cond_false FROM _dynamodb.foo WHERE id = 'ra_cond';
UPDATE _dynamodb.foo SET comment = 5 WHERE id = 'ra_cond';
SELECT other = 2 AS assert_same_value_match, comment = 5 AS assert_same_value FROM _dynamodb.foo WHERE id = 'ra_cond';

UPDATE _dynamodb.foo SET other = other + 1 WHERE id = 'ra_nosuch_atomic';
SELECT COUNT(*) = 0 AS assert_missing_id FROM _dynamodb.foo WHERE id = 'ra_nosuch_atomic';
DELETE FROM _dynamodb.foo WHERE id = 'ra_bool';

DELETE FROM _dynamodb.foo WHERE id = 'ra_inc';
DELETE FROM _dynamodb.foo WHERE id = 'ra_neg';
DELETE FROM _dynamodb.foo WHERE id = 'ra_dec';
DELETE FROM _dynamodb.foo WHERE id = 'ra_big';
DELETE FROM _dynamodb.foo WHERE id = 'ra_two';
DELETE FROM _dynamodb.foo WHERE id = 'ra_mix';
DELETE FROM _dynamodb.foo WHERE id = 'ra_str';
DELETE FROM _dynamodb.foo WHERE id = 'ra_null';
DELETE FROM _dynamodb.foo WHERE id = 'ra_missing';
DELETE FROM _dynamodb.foo WHERE id = 'ra_noother';
DELETE FROM _dynamodb.foo WHERE id = 'ra_nest';
DELETE FROM _dynamodb.foo WHERE id = 'ra_nullarr';
DELETE FROM _dynamodb.foo WHERE id = 'ra_scalar';
DELETE FROM _dynamodb.foo WHERE id = 'ra_arr';
DELETE FROM _dynamodb.foo WHERE id = 'ra_set';
DELETE FROM _dynamodb.foo WHERE id = 'ra_remove';
DELETE FROM _dynamodb.foo WHERE id = 'ra_multi';
DELETE FROM _dynamodb.foo WHERE id = 'ra_obj';
DELETE FROM _dynamodb.foo WHERE id = 'ra_cond';

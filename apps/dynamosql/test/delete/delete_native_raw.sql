DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_%';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES
  ('nd_a', '1', '"x"'),
  ('nd_b', '2', NULL),
  ('nd_c', NULL, '"y"'),
  ('nd_d', '3', '"z"'),
  ('nd_e', '{"k": 1}', '"x"'),
  ('nd_f', '4', NULL),
  ('nd_g', '5', '"x"'),
  ('nd_h', '6', '"z"'),
  ('nd_i', '7', '"z"'),
  ('nd_j', '8', NULL),
  ('nd_k', '9', NULL),
  ('nd_l', '10', '"x"'),
  ('nd_m', '11', '"x"')
;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id = 'nd_missing';
DELETE FROM _dynamodb.foo WHERE id = 'nd_a' AND other = 1;
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other <> 2;
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other < 1;
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other > 2;
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other BETWEEN 3 AND 4;
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other NOT IN (2);
DELETE FROM _dynamodb.foo WHERE id = 'nd_b' AND other IN (2, 3);
DELETE FROM _dynamodb.foo WHERE id = 'nd_c' AND other IS NOT NULL;
DELETE FROM _dynamodb.foo WHERE id = 'nd_c' AND other = 5;
DELETE FROM _dynamodb.foo WHERE id = 'nd_c' AND other <> 5;
DELETE FROM _dynamodb.foo WHERE id = 'nd_c' AND other IS NULL;
DELETE FROM _dynamodb.foo WHERE id = 'nd_d' AND comment IS NULL;
DELETE FROM _dynamodb.foo WHERE id = 'nd_d' AND comment IS NOT NULL;
DELETE FROM _dynamodb.foo WHERE id = 'nd_e' AND (comment = '"q"' OR other = 99);
DELETE FROM _dynamodb.foo WHERE id = 'nd_e' AND (comment = '"x"' OR other = 99);
DELETE FROM _dynamodb.foo WHERE id = 'nd_f' AND (comment = '"x"' OR comment IS NULL);
DELETE FROM _dynamodb.foo WHERE id = 'nd_g' AND comment <> '"x"';
DELETE FROM _dynamodb.foo WHERE id = 'nd_g' AND comment = '"x"';
DELETE FROM _dynamodb.foo WHERE id = 'nd_h' AND other BETWEEN 1 AND 5;
DELETE FROM _dynamodb.foo WHERE id = 'nd_h' AND other NOT BETWEEN 1 AND 5;
DELETE FROM _dynamodb.foo WHERE id = 'nd_i' AND other = 7 AND comment LIKE '%z%';
DELETE FROM _dynamodb.foo WHERE id = 'nd_j' AND CHAR_LENGTH(comment) > 0;
DELETE FROM _dynamodb.foo WHERE id = 'nd_j' AND other + 0 = 8;
DELETE FROM _dynamodb.foo WHERE id = 'nd_k' AND other <=> NULL;
DELETE FROM _dynamodb.foo WHERE id = 'nd_k' AND other <=> 9;
DELETE FROM _dynamodb.foo WHERE id = 'nd_l' AND other = 10 AND comment = '"x"';
DELETE FROM _dynamodb.foo WHERE id = 'nd_m' AND other = 11 AND comment = '"y"';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_%';
INSERT INTO _dynamodb.foo (id, other, comment) VALUES
  ('nd_x1', '1', '"x"'),
  ('nd_x2', '2', '"x"'),
  ('nd_x3', '77', '"keep"'),
  ('nd_y1', '5', NULL),
  ('nd_y2', '6', NULL),
  ('nd_z1', '1', NULL),
  ('nd_z2', '2', NULL),
  ('nd_v', '1', '"x"'),
  ('nd_w', '3', '"abc"')
;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id = 'nd_x1' OR id = 'nd_x2';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id IN ('nd_x3', 'nd_missing');
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_y%' AND other = 6;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id LIMIT 1;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_z%' AND other = 1;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id = 'nd_v' AND other <> comment;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id = 'nd_w' AND CHAR_LENGTH(comment) = 5;
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;
DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' AND comment LIKE '%never%';
SELECT id, other, comment FROM _dynamodb.foo WHERE id LIKE 'nd\\_%' ORDER BY id;

DELETE FROM _dynamodb.foo WHERE id LIKE 'nd\\_%';

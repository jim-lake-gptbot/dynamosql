DROP TABLE IF EXISTS _dynamodb.raw_ins_sel_src;
DROP TABLE IF EXISTS _dynamodb.raw_ins_sel;
CREATE TABLE _dynamodb.raw_ins_sel_src (id VARCHAR(768) PRIMARY KEY, other JSON, comment JSON);
CREATE TABLE _dynamodb.raw_ins_sel (id VARCHAR(768) PRIMARY KEY, other JSON, comment JSON);
INSERT INTO _dynamodb.raw_ins_sel_src (id, other, comment) VALUES ("s1", '456', '"src one"'), ("s2", '7', NULL), ("s3", NULL, '"src three"');

-- INSERT ... SELECT with CAST on the source columns
INSERT INTO _dynamodb.raw_ins_sel (id, other, comment) SELECT id, CAST(other AS SIGNED), comment FROM _dynamodb.raw_ins_sel_src;
SELECT id, other IS NULL AS assert_other, comment = 'src three' AS assert_comment FROM _dynamodb.raw_ins_sel WHERE id = "s3";
SELECT JSON_UNQUOTE(other) = '456' AS assert_other, JSON_UNQUOTE(comment) = 'src one' AS assert_comment FROM _dynamodb.raw_ins_sel WHERE id = "s1";
SELECT JSON_UNQUOTE(other) = '7' AS assert_other, comment IS NULL AS assert_comment FROM _dynamodb.raw_ins_sel WHERE id = "s2";

-- INSERT IGNORE ... SELECT with CAST and a computed literal, duplicate keys are skipped
INSERT IGNORE INTO _dynamodb.raw_ins_sel (id, other, comment) SELECT id, CAST(other AS SIGNED) + 1, "ignored" FROM _dynamodb.raw_ins_sel_src WHERE id = "s1";
SELECT JSON_UNQUOTE(other) = '456' AS assert_other, JSON_UNQUOTE(comment) = 'src one' AS assert_comment FROM _dynamodb.raw_ins_sel WHERE id = "s1";

-- INSERT ... SELECT with computed non-JSON expressions assigned to JSON columns
INSERT INTO _dynamodb.raw_ins_sel (id, other, comment) SELECT CONCAT(id, "_copy"), CAST(other AS SIGNED), CONCAT(comment, " copy") FROM _dynamodb.raw_ins_sel_src WHERE id = "s1";
SELECT JSON_UNQUOTE(other) = '456' AS assert_other, JSON_UNQUOTE(comment) = '"src one" copy' AS assert_comment FROM _dynamodb.raw_ins_sel WHERE id = "s1_copy";

-- JSON strings that look like other JSON types survive raw-to-raw copy as strings
DROP TABLE IF EXISTS _dynamodb.raw_ins_sel_str;
CREATE TABLE _dynamodb.raw_ins_sel_str (id VARCHAR(768) PRIMARY KEY, v JSON);
INSERT INTO _dynamodb.raw_ins_sel_str (id, v) VALUES ('num', '"5"'), ('float', '"1.5"'), ('obj', '"{\\"a\\":1}"'), ('arr', '"[1,2]"'), ('quoted', '"\\"q\\""'), ('plain', '"hello"');
SELECT COUNT(*) = 6 AS assert_count, SUM(JSON_TYPE(v) = 'STRING') = 6 AS assert_all_string FROM _dynamodb.raw_ins_sel_str;
DROP TABLE IF EXISTS _dynamodb.raw_ins_sel_str_dst;
CREATE TABLE _dynamodb.raw_ins_sel_str_dst (id VARCHAR(768) PRIMARY KEY, v JSON);
INSERT INTO _dynamodb.raw_ins_sel_str_dst (id, v) SELECT id, v FROM _dynamodb.raw_ins_sel_str;
SELECT COUNT(*) = 6 AS assert_count, SUM(JSON_TYPE(v) = 'STRING') = 6 AS assert_all_string FROM _dynamodb.raw_ins_sel_str_dst;
SELECT JSON_UNQUOTE(v) = '5' AS assert_num FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'num';
SELECT JSON_UNQUOTE(v) = '1.5' AS assert_float FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'float';
SELECT JSON_UNQUOTE(v) = '{"a":1}' AS assert_obj FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'obj';
SELECT JSON_UNQUOTE(v) = '[1,2]' AS assert_arr FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'arr';
SELECT JSON_UNQUOTE(v) = '"q"' AS assert_quoted FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'quoted';
SELECT JSON_UNQUOTE(v) = 'hello' AS assert_plain FROM _dynamodb.raw_ins_sel_str_dst WHERE id = 'plain';

-- CTAS from a raw table keeps the same strings
DROP TABLE IF EXISTS _dynamodb.raw_ins_sel_str_ctas;
CREATE TABLE _dynamodb.raw_ins_sel_str_ctas (id VARCHAR(768) PRIMARY KEY, v JSON) AS SELECT id, v FROM _dynamodb.raw_ins_sel_str;
SELECT COUNT(*) = 6 AS assert_count, SUM(JSON_TYPE(v) = 'STRING') = 6 AS assert_all_string FROM _dynamodb.raw_ins_sel_str_ctas;

-- Copying a second time (copy of a copy) is stable
INSERT INTO _dynamodb.raw_ins_sel_str_dst (id, v) SELECT CONCAT(id, '2'), v FROM _dynamodb.raw_ins_sel_str_dst;
SELECT COUNT(*) = 12 AS assert_count, SUM(JSON_TYPE(v) = 'STRING') = 12 AS assert_all_string FROM _dynamodb.raw_ins_sel_str_dst;
DROP TABLE _dynamodb.raw_ins_sel_str_ctas, _dynamodb.raw_ins_sel_str_dst, _dynamodb.raw_ins_sel_str, _dynamodb.raw_ins_sel, _dynamodb.raw_ins_sel_src;

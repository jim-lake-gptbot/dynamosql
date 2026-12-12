CREATE DATABASE mvcc_select_t;
CREATE TABLE mvcc_select_t.int_pk (id INT PRIMARY KEY, name VARCHAR(20), note VARCHAR(20)) ENGINE=mvcc;
INSERT INTO mvcc_select_t.int_pk VALUES (3, 'c', NULL);
INSERT INTO mvcc_select_t.int_pk VALUES (1, 'a', 'x');
INSERT INTO mvcc_select_t.int_pk VALUES (2, 'b', 'y');
SELECT * FROM mvcc_select_t.int_pk ORDER BY id;
SELECT COUNT(*) = 3 AS assert_int_pk_count FROM mvcc_select_t.int_pk;
SELECT name = 'b' AS assert_int_pk_where_pk FROM mvcc_select_t.int_pk WHERE id = 2;
SELECT COUNT(*) = 2 AS assert_int_pk_where_col FROM mvcc_select_t.int_pk WHERE note IS NOT NULL;
SELECT id FROM mvcc_select_t.int_pk ORDER BY id DESC LIMIT 2;
SELECT COUNT(*) = 2 AS assert_int_pk_limit FROM (SELECT id FROM mvcc_select_t.int_pk LIMIT 2) AS limited;
CREATE TABLE mvcc_select_t.varchar_pk (code VARCHAR(10) COLLATE utf8mb4_0900_bin PRIMARY KEY, n INT) ENGINE=mvcc;
INSERT INTO mvcc_select_t.varchar_pk VALUES ('b', 2);
INSERT INTO mvcc_select_t.varchar_pk VALUES ('a  ', 1);
INSERT INTO mvcc_select_t.varchar_pk VALUES ('a', 0);
SELECT code, n FROM mvcc_select_t.varchar_pk ORDER BY code;
SELECT n = 1 AS assert_varchar_pk_trailing FROM mvcc_select_t.varchar_pk WHERE code = 'a  ';
SELECT COUNT(*) = 3 AS assert_varchar_pk_count FROM mvcc_select_t.varchar_pk;
CREATE TABLE mvcc_select_t.composite_pk (a INT, b VARCHAR(5), c INT, PRIMARY KEY (a, b)) ENGINE=mvcc;
INSERT INTO mvcc_select_t.composite_pk VALUES (1, 'x', 10);
INSERT INTO mvcc_select_t.composite_pk VALUES (1, 'y', 11);
INSERT INTO mvcc_select_t.composite_pk VALUES (2, 'x', 20);
SELECT a, b, c FROM mvcc_select_t.composite_pk ORDER BY a, b;
SELECT c = 11 AS assert_composite_where FROM mvcc_select_t.composite_pk WHERE a = 1 AND b = 'y';
SELECT COUNT(*) = 3 AS assert_composite_count FROM mvcc_select_t.composite_pk;
CREATE TABLE mvcc_select_t.no_pk (v INT, w VARCHAR(5)) ENGINE=mvcc;
INSERT INTO mvcc_select_t.no_pk VALUES (7, 'p');
INSERT INTO mvcc_select_t.no_pk VALUES (8, 'q');
SELECT * FROM mvcc_select_t.no_pk ORDER BY v;
SELECT COUNT(*) = 2 AS assert_no_pk_count FROM mvcc_select_t.no_pk;
CREATE TABLE mvcc_select_t.empty_t (id INT PRIMARY KEY, v INT) ENGINE=mvcc;
SELECT * FROM mvcc_select_t.empty_t;
SELECT COUNT(*) = 0 AS assert_empty FROM mvcc_select_t.empty_t;
CREATE TABLE mvcc_select_t.typed (
  id INT PRIMARY KEY,
  d DATE,
  dt DATETIME(3),
  ts TIMESTAMP(0) NULL,
  t TIME(3),
  y YEAR,
  dec2 DECIMAL(10,2),
  dec5 DECIMAL(30,5),
  dbl DOUBLE,
  j JSON,
  bin VARBINARY(8),
  blb BLOB
) ENGINE=mvcc;
INSERT INTO mvcc_select_t.typed (id, d, dt, ts, t, y, dec2, dec5, dbl, j, bin, blb) VALUES (1, '2024-01-15', '2024-01-15 10:30:00.123', '2024-01-15 10:30:00', '-838:59:59.000', 2024, 12.34, '123456789012345678901234.56789', 1.5, '{"a": 1}', X'0001FF', X'00AB');
INSERT INTO mvcc_select_t.typed (id) VALUES (2);
SELECT d, dt, ts, t, y, dec2, dec5, dbl, j, bin, blb FROM mvcc_select_t.typed WHERE id = 1;
SELECT d IS NULL AND dt IS NULL AND ts IS NULL AND t IS NULL AND y IS NULL AND dec2 IS NULL AND dbl IS NULL AS assert_nulls FROM mvcc_select_t.typed WHERE id = 2;
SELECT y = 2024 AS assert_year FROM mvcc_select_t.typed WHERE id = 1;
SELECT dec2 = 12.34 AS assert_decimal_2 FROM mvcc_select_t.typed WHERE id = 1;
SELECT dec5 = '123456789012345678901234.56789' AS assert_decimal_30 FROM mvcc_select_t.typed WHERE id = 1;
SELECT dbl = 1.5 AS assert_double FROM mvcc_select_t.typed WHERE id = 1;
SELECT bin = X'0001FF' AND blb = X'00AB' AS assert_binary FROM mvcc_select_t.typed WHERE id = 1;
SELECT t = '-838:59:59.000' AS assert_time FROM mvcc_select_t.typed WHERE id = 1;
SELECT d = '2024-01-15' AS assert_date FROM mvcc_select_t.typed WHERE id = 1;
DROP DATABASE mvcc_select_t;

-- CREATE DATABASE
CREATE DATABASE IF NOT EXISTS test_create_db;
CREATE DATABASE IF NOT EXISTS test_create_db;
DROP DATABASE test_create_db;

-- Create table with single column
DROP TABLE IF EXISTS _dynamodb.test123;
CREATE TABLE _dynamodb.test123 (id DOUBLE PRIMARY KEY);
INSERT INTO _dynamodb.test123 (id) VALUES (1);
SELECT * FROM _dynamodb.test123;
DROP TABLE _dynamodb.test123;

-- Create table with composite primary key
DROP TABLE IF EXISTS _dynamodb.test1234;
CREATE TABLE _dynamodb.test1234 (key1 DOUBLE, key2 DOUBLE, other JSON, PRIMARY KEY (key1, key2));
INSERT INTO _dynamodb.test1234 (key1, key2, other) VALUES (1, 2, '100');
SELECT * FROM _dynamodb.test1234;
DROP TABLE _dynamodb.test1234;

-- CREATE TABLE IF NOT EXISTS
DROP TABLE IF EXISTS _dynamodb.test123;
CREATE TABLE IF NOT EXISTS _dynamodb.test123 (id DOUBLE PRIMARY KEY);
CREATE TABLE IF NOT EXISTS _dynamodb.test123 (id DOUBLE PRIMARY KEY);
DROP TABLE _dynamodb.test123;

-- ORDER BY over raw index-ordered query scans
DROP TABLE IF EXISTS _dynamodb.order_by_scan;
CREATE TABLE _dynamodb.order_by_scan (h DOUBLE, r DOUBLE, v JSON, PRIMARY KEY (h, r));
INSERT INTO _dynamodb.order_by_scan (h, r, v) VALUES (1, 3, '"x"'), (1, 1, '"z"'), (1, 2, '"y"'), (2, 5, '"p"'), (2, 4, '"q"');
SELECT r FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY r;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY r DESC;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 1 AND r >= 2 ORDER BY r DESC;
SELECT h FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY h;
SELECT h FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY h DESC;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY r LIMIT 2;
SELECT r, v FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY v, r;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 1 ORDER BY r, h DESC;
SELECT r, v FROM _dynamodb.order_by_scan WHERE h = 2 ORDER BY v, r;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 2 ORDER BY r, h DESC;
SELECT r FROM _dynamodb.order_by_scan WHERE h = 2 ORDER BY r DESC;
SELECT r FROM _dynamodb.order_by_scan ORDER BY r;
DROP TABLE _dynamodb.order_by_scan;

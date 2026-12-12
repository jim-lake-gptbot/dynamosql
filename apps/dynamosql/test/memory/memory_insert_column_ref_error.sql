CREATE DATABASE IF NOT EXISTS mem_insert_colref_err_db;
USE mem_insert_colref_err_db;
CREATE TEMPORARY TABLE colref_err (
  a INT,
  b INT
);
INSERT INTO colref_err (a, b) VALUES (1, zz);
CREATE TEMPORARY TABLE colref_nn_err (
  a INT NOT NULL,
  b INT
);
INSERT INTO colref_nn_err (b) VALUES (a);
USE _dynamodb;
DROP DATABASE mem_insert_colref_err_db;

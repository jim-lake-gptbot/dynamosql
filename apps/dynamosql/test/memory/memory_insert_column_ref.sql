CREATE DATABASE IF NOT EXISTS mem_insert_colref_db;
USE mem_insert_colref_db;
CREATE TEMPORARY TABLE colref (
  a INT DEFAULT 5,
  b INT,
  c INT DEFAULT (a + 1)
);
INSERT INTO colref (a, b) VALUES (1, a);
INSERT INTO colref (a, b) VALUES (a, 2);
INSERT INTO colref (a, b) VALUES (b, 2);
INSERT INTO colref (a, b) VALUES (1, DEFAULT(a) + 1);
INSERT INTO colref (a, b) VALUES (1, c);
INSERT INTO colref (b, c) VALUES (1, a);
INSERT INTO colref (b, c) VALUES (DEFAULT, DEFAULT);
INSERT INTO colref SET a = 3, b = a + 1;
INSERT INTO colref SET b = colref.a + 1, a = 2;
INSERT INTO colref (a, b) VALUES (1, a + 10), (2, a + 10);
SELECT a, b, c FROM colref ORDER BY a, b, c;
CREATE TEMPORARY TABLE colref_nn (
  a INT NOT NULL DEFAULT 8,
  b INT
);
INSERT INTO colref_nn (b) VALUES (a);
SELECT a, b FROM colref_nn;
CREATE TEMPORARY TABLE colref_src (x INT);
INSERT INTO colref_src VALUES (10);
CREATE TEMPORARY TABLE colref_pk (id INT PRIMARY KEY, a INT DEFAULT 5, b INT);
INSERT INTO colref_pk (id, a, b) VALUES (1, 2, (SELECT x FROM colref_src) + a);
INSERT INTO colref_pk (id, a, b) VALUES (1, 7, a * 2) ON DUPLICATE KEY UPDATE b = VALUES(b) + a;
REPLACE INTO colref_pk (id, a, b) VALUES (3, 4, a + id);
REPLACE INTO colref_pk SET id = 4, b = id + a;
SELECT id, a, b FROM colref_pk ORDER BY id;
SET SESSION sql_mode = '';
CREATE TEMPORARY TABLE colref_ns (id INT PRIMARY KEY, n INT NOT NULL, b INT);
INSERT INTO colref_ns (id, b) VALUES (1, n + 1);
SELECT id, n, b FROM colref_ns;
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION';
USE _dynamodb;
DROP DATABASE mem_insert_colref_db;

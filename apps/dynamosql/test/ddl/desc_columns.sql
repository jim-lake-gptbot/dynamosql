USE _dynamodb;
CREATE TEMPORARY TABLE desc_probe (
  id INT NOT NULL,
  name VARCHAR(20) NOT NULL DEFAULT 'none',
  note CHAR(3),
  amount DECIMAL(10,2),
  code INT,
  PRIMARY KEY (id),
  KEY code_idx (code)
) ENGINE=MEMORY;
DESCRIBE desc_probe;
DESC desc_probe;
SHOW COLUMNS FROM desc_probe LIKE 'n%';
SHOW COLUMNS FROM desc_probe LIKE 'NAME';
SHOW COLUMNS FROM desc_probe LIKE 'zzz';
SHOW FULL COLUMNS FROM desc_probe LIKE 'c_de';
SHOW FIELDS FROM desc_probe LIKE '%e';
DESC desc_probe name;
DESCRIBE desc_probe NAME;
DESC desc_probe missing_col;
DESC desc_probe 'n%';
DROP TEMPORARY TABLE desc_probe;

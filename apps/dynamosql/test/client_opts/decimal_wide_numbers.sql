-- decimalNumbers option with DECIMAL precision above 15: strings (false) or numbers (true)
USE _dynamodb;
CREATE TEMPORARY TABLE _dynamodb.client_opts_wide (id INT PRIMARY KEY, w DECIMAL(30,10), p DECIMAL(16,2), s DECIMAL(15,2));
INSERT INTO _dynamodb.client_opts_wide (id, w, p, s) VALUES (1, 9007199254740993.0000000000, 9999999999999.99, 9999999999999.99), (2, -0.0000000001, -0.01, -0.01), (3, NULL, NULL, NULL), (4, 1.5, 2.5, 0);
SELECT id, w, p, s FROM _dynamodb.client_opts_wide ORDER BY id;
SELECT id, w + 1 AS wp, p * 2 AS p2 FROM _dynamodb.client_opts_wide ORDER BY id;
DROP TEMPORARY TABLE _dynamodb.client_opts_wide;

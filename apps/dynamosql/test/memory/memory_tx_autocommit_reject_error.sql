DROP DATABASE IF EXISTS mem_tx_acr;
CREATE DATABASE mem_tx_acr;
USE mem_tx_acr;

SET autocommit = 0;
SET autocommit = '1';
SELECT @@autocommit;
SET autocommit = 2;
SELECT @@autocommit;
SET autocommit = -1;
SELECT @@autocommit;
SET autocommit = NULL;
SELECT @@autocommit;
SET autocommit = 'abc';
SELECT @@autocommit;
SET autocommit = @unset_autocommit_value;
SELECT @@autocommit;
SET autocommit = 1.5;
SELECT @@autocommit;

SET autocommit = 1;
DROP DATABASE mem_tx_acr;

DROP DATABASE IF EXISTS mem_tx_acshow;
CREATE DATABASE mem_tx_acshow;
USE mem_tx_acshow;

SHOW VARIABLES LIKE 'autocommit';
SET autocommit = 0;
SHOW VARIABLES LIKE 'autocommit';
SELECT @@autocommit;
SET autocommit = 1;
SHOW VARIABLES LIKE 'autocommit';
SELECT @@autocommit;
SET SESSION autocommit = 0;
SHOW SESSION VARIABLES LIKE 'autocommit';
SET autocommit = 1;
SHOW SESSION VARIABLES LIKE 'autocommit';

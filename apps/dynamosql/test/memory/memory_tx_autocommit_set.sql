DROP DATABASE IF EXISTS mem_tx_acs;
CREATE DATABASE mem_tx_acs;
USE mem_tx_acs;

SELECT @@autocommit;
SELECT @@session.autocommit;
SET autocommit = 0;
SELECT @@autocommit;
SELECT @@session.autocommit;
SET autocommit = 1;
SELECT @@autocommit;

SET autocommit = 'OFF';
SELECT @@autocommit;
SET autocommit = FALSE;
SELECT @@autocommit;
SET autocommit = true;
SELECT @@autocommit;
SET autocommit = OFF;
SELECT @@autocommit;
SET autocommit = ON;
SELECT @@autocommit;
SET autocommit = On;
SELECT @@autocommit;
SET autocommit = off;
SELECT @@autocommit;
SET autocommit = 'OFF';
SELECT @@autocommit;
SET autocommit = 'on';
SELECT @@autocommit;
SET autocommit = DEFAULT;
SELECT @@autocommit;

SET SESSION autocommit = 0;
SELECT @@autocommit;
SET LOCAL autocommit = 1;
SELECT @@autocommit;
SET @@autocommit = 0;
SELECT @@autocommit;
SET @@session.autocommit = 1;
SELECT @@autocommit;
SET @@local.autocommit = 0;
SELECT @@autocommit;

SET autocommit = 1, @a = 1;
SELECT @@autocommit, @a;
SET @a = 2, autocommit = 0;
SELECT @@autocommit, @a;

SET autocommit = off, @a = 3;
SELECT @@autocommit, @a;
SET @a = 4, autocommit = ON;
SELECT @@autocommit, @a;
SET SESSION autocommit = OFF;
SELECT @@autocommit;
SET @@autocommit = on;
SELECT @@autocommit;
SET @@session.autocommit = OFF;
SELECT @@autocommit;
SET LOCAL autocommit = ON;
SELECT @@autocommit;

SET autocommit = 1;
DROP DATABASE mem_tx_acs;

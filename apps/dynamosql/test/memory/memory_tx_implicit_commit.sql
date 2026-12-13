DROP DATABASE IF EXISTS mem_tx_ic;
CREATE DATABASE mem_tx_ic;
USE mem_tx_ic;
CREATE TEMPORARY TABLE tx_data (id INT PRIMARY KEY, v VARCHAR(20));
CREATE TABLE mt_drop (id INT PRIMARY KEY) ENGINE=MEMORY;
CREATE TABLE mt_idx (id INT PRIMARY KEY, v INT) ENGINE=MEMORY;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (1, 'create table');
CREATE TABLE mt_new (id INT PRIMARY KEY, v INT) ENGINE=MEMORY;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (2, 'drop table');
DROP TABLE mt_drop;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (3, 'create database');
CREATE DATABASE mem_tx_ic_new;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (4, 'drop database');
DROP DATABASE mem_tx_ic_new;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (5, 'ctas');
CREATE TABLE mt_ctas ENGINE=MEMORY AS SELECT id FROM tx_data WHERE id = 1;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;
SELECT id FROM mt_ctas ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (6, 'create index');
CREATE INDEX mt_idx_v ON mt_idx (v);
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (7, 'drop index');
DROP INDEX mt_idx_v ON mt_idx;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (8, 'alter table');
ALTER TABLE mt_idx ADD COLUMN w INT AFTER v;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;
SHOW COLUMNS FROM mt_idx;

START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (9, 'start transaction');
START TRANSACTION;
INSERT INTO tx_data (id, v) VALUES (10, 'second transaction');
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

BEGIN;
INSERT INTO tx_data (id, v) VALUES (11, 'begin');
BEGIN;
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

CREATE TABLE mt_noop (id INT PRIMARY KEY) ENGINE=MEMORY;
ROLLBACK;
SELECT id FROM mt_noop ORDER BY id;
INSERT INTO tx_data (id, v) VALUES (12, 'autocommit');
ROLLBACK;
SELECT id, v FROM tx_data ORDER BY id;

DROP TEMPORARY TABLE IF EXISTS tx_data;
DROP DATABASE mem_tx_ic;

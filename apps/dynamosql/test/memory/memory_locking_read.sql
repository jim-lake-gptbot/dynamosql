DROP DATABASE IF EXISTS mem_lock_read;
CREATE DATABASE mem_lock_read;
USE mem_lock_read;
CREATE TABLE lk_mem (id INT PRIMARY KEY, v INT, KEY lk_mem_v (v)) ENGINE=MEMORY;
CREATE TABLE lk_mem2 (id INT PRIMARY KEY, w INT) ENGINE=MEMORY;
CREATE TEMPORARY TABLE lk_tmp (id INT PRIMARY KEY, v INT, KEY lk_tmp_v (v));
CREATE TEMPORARY TABLE lk_tmp2 (id INT PRIMARY KEY, w INT);
INSERT INTO lk_mem (id, v) VALUES (1, 10), (2, 20), (3, 30);
INSERT INTO lk_mem2 (id, w) VALUES (1, 100), (2, 200), (4, 400);
INSERT INTO lk_tmp (id, v) VALUES (1, 10), (2, 20), (3, 30);
INSERT INTO lk_tmp2 (id, w) VALUES (1, 100), (2, 200), (4, 400);

SELECT id, v FROM lk_mem WHERE id = 1 FOR UPDATE;
SELECT id, v FROM lk_tmp WHERE id = 1 FOR UPDATE;
SELECT id, v FROM lk_mem ORDER BY id FOR SHARE;
SELECT id, v FROM lk_tmp ORDER BY id FOR SHARE;
SELECT id, v FROM lk_mem ORDER BY id LOCK IN SHARE MODE;
SELECT id, v FROM lk_tmp ORDER BY id LOCK IN SHARE MODE;
SELECT id, v FROM lk_mem WHERE v = 20 FOR UPDATE;
SELECT id, v FROM lk_tmp WHERE v = 20 FOR UPDATE;
SELECT id, v FROM lk_mem WHERE id = 2 FOR UPDATE NOWAIT;
SELECT id, v FROM lk_tmp WHERE id = 2 FOR UPDATE NOWAIT;
SELECT id, v FROM lk_mem WHERE id = 2 FOR SHARE NOWAIT;
SELECT id, v FROM lk_tmp WHERE id = 2 FOR SHARE NOWAIT;
SELECT id, v FROM lk_mem ORDER BY id FOR UPDATE SKIP LOCKED;
SELECT id, v FROM lk_tmp ORDER BY id FOR UPDATE SKIP LOCKED;
SELECT id, v FROM lk_mem ORDER BY id LIMIT 2 FOR SHARE SKIP LOCKED;
SELECT id, v FROM lk_tmp ORDER BY id LIMIT 2 FOR SHARE SKIP LOCKED;

SELECT a.id, a.v, b.w FROM lk_mem a JOIN lk_mem2 b ON a.id = b.id ORDER BY a.id FOR UPDATE OF a;
SELECT a.id, a.v, b.w FROM lk_tmp a JOIN lk_tmp2 b ON a.id = b.id ORDER BY a.id FOR UPDATE OF a;
SELECT a.id, a.v, b.w FROM lk_mem a JOIN lk_mem2 b ON a.id = b.id ORDER BY a.id FOR SHARE OF b SKIP LOCKED;
SELECT a.id, a.v, b.w FROM lk_tmp a JOIN lk_tmp2 b ON a.id = b.id ORDER BY a.id FOR SHARE OF b SKIP LOCKED;
SELECT a.id, a.v, b.w FROM lk_mem a JOIN lk_mem2 b ON a.id = b.id ORDER BY a.id FOR UPDATE OF a, b NOWAIT;
SELECT a.id, a.v, b.w FROM lk_tmp a JOIN lk_tmp2 b ON a.id = b.id ORDER BY a.id FOR UPDATE OF a, b NOWAIT;
SELECT x.id, y.w FROM lk_mem AS x JOIN lk_mem2 AS y ON x.id = y.id ORDER BY x.id LOCK IN SHARE MODE;
SELECT x.id, y.w FROM lk_tmp AS x JOIN lk_tmp2 AS y ON x.id = y.id ORDER BY x.id LOCK IN SHARE MODE;
SELECT x.id, y.w FROM lk_mem AS x JOIN lk_mem2 AS y ON x.id = y.id ORDER BY x.id FOR SHARE OF x NOWAIT FOR UPDATE OF y SKIP LOCKED;
SELECT x.id, y.w FROM lk_tmp AS x JOIN lk_tmp2 AS y ON x.id = y.id ORDER BY x.id FOR SHARE OF x NOWAIT FOR UPDATE OF y SKIP LOCKED;
SELECT x.id, y.w FROM lk_mem AS x JOIN lk_mem2 AS y ON x.id = y.id ORDER BY x.id FOR UPDATE OF x FOR SHARE OF y;
SELECT x.id, y.w FROM lk_tmp AS x JOIN lk_tmp2 AS y ON x.id = y.id ORDER BY x.id FOR UPDATE OF x FOR SHARE OF y;
SELECT a.id, a.v, t2.w FROM lk_mem a JOIN lk_mem2 t2 ON a.id = t2.id ORDER BY a.id FOR UPDATE OF t2 SKIP LOCKED;
SELECT a.id, a.v, t2.w FROM lk_tmp a JOIN lk_tmp2 t2 ON a.id = t2.id ORDER BY a.id FOR UPDATE OF t2 SKIP LOCKED;

START TRANSACTION;
SELECT id, v FROM lk_mem WHERE id = 1 FOR UPDATE;
UPDATE lk_mem SET v = v + 1 WHERE id = 1;
SELECT id, v FROM lk_mem WHERE id = 1 FOR UPDATE NOWAIT;
SELECT id, v FROM lk_mem WHERE id = 1 FOR SHARE;
SELECT id, v FROM lk_tmp WHERE id = 1 FOR UPDATE;
UPDATE lk_tmp SET v = v + 1 WHERE id = 1;
SELECT id, v FROM lk_tmp WHERE id = 1 FOR UPDATE NOWAIT;
SELECT id, v FROM lk_tmp WHERE id = 1 FOR SHARE;
COMMIT;
SELECT id, v FROM lk_mem ORDER BY id;
SELECT id, v FROM lk_tmp ORDER BY id;

START TRANSACTION;
SELECT id, v FROM lk_mem ORDER BY id FOR UPDATE;
ROLLBACK;
SELECT id, v FROM lk_mem ORDER BY id;

START TRANSACTION;
SELECT a.id, b.w FROM lk_mem a JOIN lk_mem2 b ON a.id = b.id FOR SHARE OF a;
SELECT id, v FROM lk_tmp WHERE id = 3 FOR UPDATE SKIP LOCKED;
COMMIT;

START TRANSACTION;
SELECT id, v FROM lk_tmp WHERE id = 1 FOR UPDATE NOWAIT;
SELECT id, v FROM lk_tmp WHERE id = 2 FOR UPDATE SKIP LOCKED;
SELECT id, v FROM lk_tmp WHERE id = 3 FOR SHARE;
SELECT id, v FROM lk_tmp WHERE id = 3 FOR UPDATE;
COMMIT;

DROP TEMPORARY TABLE IF EXISTS lk_tmp;
DROP TEMPORARY TABLE IF EXISTS lk_tmp2;
DROP DATABASE mem_lock_read;

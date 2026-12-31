USE mvcc_boot;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48650 AND 48669;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48770 AND 48779;
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51060 AND 51069;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639;
DELETE FROM mvcc_boot.heap WHERE v BETWEEN 48740 AND 48749;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48780 AND 48799;
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51070 AND 51079;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48600, 'a', 1), (48601, 'b', 2);
-- one batch, two pre-existing keys each hit twice with different incoming values,
-- update expression combines old row and incoming row
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48600, 'c', 3), (48601, 'd', 4), (48600, 'e', 5), (48601, 'f', 6) ON DUPLICATE KEY UPDATE qty = qty + VALUES(qty) + 1, name = CONCAT(name, VALUES(name));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619 ORDER BY id;
-- batch mixes an existing key and a new key; VALUES() reads an omitted column (default NULL)
-- and a column that is not an update target
INSERT INTO mvcc_boot.orders (id, name) VALUES (48600, 'g'), (48602, 'h') ON DUPLICATE KEY UPDATE qty = VALUES(qty) + 1, name = CONCAT(name, VALUES(id));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619 ORDER BY id;
-- multi-row UPDATE with left-to-right SET: later item sees the already-updated column
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48603, 'm', 100), (48604, 'n', 200);
UPDATE mvcc_boot.orders SET qty = qty + 10, name = CONCAT(name, ':', qty) WHERE id IN (48603, 48604);
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id IN (48603, 48604) ORDER BY id;
UPDATE mvcc_boot.orders SET name = CONCAT(name, SLEEP(0), '!') WHERE id = 48603 AND qty >= SLEEP(0);
SELECT id, name, qty FROM mvcc_boot.orders WHERE id IN (48603, 48604) ORDER BY id;
-- UPDATE matching zero rows
UPDATE mvcc_boot.orders SET qty = qty + 1 WHERE id = 48619;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48619;
-- INSERT cell with async function
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48610, CONCAT('q', SLEEP(0)), SLEEP(0) + 3);
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48610;
-- batch ODKU where VALUES() reads columns that are not update targets
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48650, 7, 'i1', 48650, 'i1@x.io', 'n1'), (48651, 8, 'i2', 48651, 'i2@x.io', 'n2');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48650, 1, 'z1', 48650, 'i1@x.io', 'n1'), (48651, 2, 'z2', 48651, 'i2@x.io', 'n2') ON DUPLICATE KEY UPDATE score = score + VALUES(code) + 1, nick = VALUES(tag);
SELECT ROW_COUNT() AS affected;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id BETWEEN 48650 AND 48669 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score IN (48658, 48660) ORDER BY id;
-- per-row column defaults across a multi-row INSERT, including the async-suspended row
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51060, 2), (51061, 3), (51062, DEFAULT);
SELECT id, v, twice, note, tag, js, HEX(blb) AS blb_hex FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51060 AND 51069 ORDER BY id;
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51063, SLEEP(0));
SELECT id, v, twice, note, tag FROM mvcc_boot.dyn_defaults WHERE id = 51063;
-- chained ODKU: a later item reads the value assigned by an earlier item in the same clause, VALUES() still reads the incoming row
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48611, 'a', 1), (48612, 'b', 2);
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48611, 'x', 5), (48612, 'y', 6) ON DUPLICATE KEY UPDATE qty = qty + 1, name = CONCAT(name, ':', qty), qty = qty + VALUES(qty);
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id IN (48611, 48612) ORDER BY id;
-- ODKU double assignment to the same column: the second item reads the first item's new value
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48611, 'z', 9) ON DUPLICATE KEY UPDATE qty = qty + 1, qty = qty * 2;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id IN (48611, 48612) ORDER BY id;
-- converted carry: a later item reads the stored value of the column assigned before it, including after an async operand
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48613, 'p', 3), (48614, 'q', 4);
UPDATE mvcc_boot.orders SET qty = '007', name = CONCAT(name, ':', qty) WHERE id = 48613;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48613;
UPDATE mvcc_boot.orders SET qty = '008', name = CONCAT(name, SLEEP(0), qty) WHERE id = 48613;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48613;
-- ODKU carries the converted value while VALUES() keeps the incoming row
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48613, 'z', 91) ON DUPLICATE KEY UPDATE qty = '009', name = CONCAT(qty, '/', VALUES(qty));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48613;
-- net-zero double assignment is not a change, on the single-row and the range path
UPDATE mvcc_boot.orders SET qty = qty + 1, qty = qty - 1 WHERE id = 48614;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48614;
UPDATE mvcc_boot.orders SET qty = qty + 1, qty = qty - 1 WHERE id BETWEEN 48613 AND 48614;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48613 AND 48614 ORDER BY id;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48614, 'q', 4) ON DUPLICATE KEY UPDATE qty = qty + 1, qty = qty - 1;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48614;
-- async suspension inside the ODKU clause: a later item reads the converted value the clause already stored for its column
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48615, 'a', 1);
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48615, 'b', 9) ON DUPLICATE KEY UPDATE qty = qty + SLEEP(0), name = CONCAT(name, ':', qty, '/', VALUES(qty));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48615;
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48615, 'c', 99) ON DUPLICATE KEY UPDATE qty = '008', name = CONCAT(qty, SLEEP(0), VALUES(qty));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48615;
-- ODKU batch suspending on every row, then converted carry on the multi-row range path
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48616, 'd', 2), (48617, 'e', 3);
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48616, 'x', 5), (48617, 'y', 6) ON DUPLICATE KEY UPDATE qty = qty + SLEEP(0), name = CONCAT(name, SLEEP(0), VALUES(name));
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48616 AND 48617 ORDER BY id;
UPDATE mvcc_boot.orders SET qty = '012', name = CONCAT(name, '=', qty) WHERE id BETWEEN 48616 AND 48617;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48616 AND 48617 ORDER BY id;
-- UPDATE with DEFAULT must see the NEW value of a column assigned earlier in the same statement
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51064, 3);
UPDATE mvcc_boot.dyn_defaults SET v = 10, twice = DEFAULT WHERE id = 51064;
SELECT ROW_COUNT() AS affected;
SELECT id, v, twice FROM mvcc_boot.dyn_defaults WHERE id = 51064;
-- MVCC change detection is value-based: temporal and JSON round-trips are not changes
INSERT INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt) VALUES (51065, 1, 'r', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00');
INSERT INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt) VALUES (51066, 1, 'r', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00');
-- an UPDATE whose only assignments return the stored values is not a change and must not stamp
UPDATE mvcc_boot.dyn_defaults SET dt = dt + INTERVAL 0 SECOND, note = CAST(note AS CHAR) WHERE id = 51065;
SELECT ROW_COUNT() AS affected;
SELECT id, v, note, CAST(created AS CHAR) AS created, CAST(updated AS CHAR) AS updated, CAST(dt AS CHAR) AS dt FROM mvcc_boot.dyn_defaults WHERE id = 51065;
-- an ODKU round-trip of the stored value is not a change, an ODKU that changes a column is
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51065, 1) ON DUPLICATE KEY UPDATE dt = CAST(dt AS CHAR);
SELECT ROW_COUNT() AS affected;
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51066, 1) ON DUPLICATE KEY UPDATE dt = CAST(dt AS CHAR), v = v + 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM mvcc_boot.dyn_defaults WHERE id IN (51065, 51066) ORDER BY id;
-- REPLACE of a row identical in every column is one affected row
INSERT INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt) VALUES (51067, 1, 'q', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00');
REPLACE INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt) VALUES (51067, 1, 'q', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00');
SELECT ROW_COUNT() AS affected;
REPLACE INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt) VALUES (51067, 2, 'q', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00');
SELECT ROW_COUNT() AS affected;
-- a reordered JSON document is not a change
INSERT INTO mvcc_boot.dyn_defaults (id, v, note, created, updated, dt, js) VALUES (51068, 1, 's', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00.123', '2026-01-01 00:00:00', '{"a":1,"b":2}');
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51068, 1) ON DUPLICATE KEY UPDATE js = '{"b":2,"a":1}', v = v + 0;
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(updated AS CHAR) AS updated FROM mvcc_boot.dyn_defaults WHERE id = 51068;
-- INSERT IGNORE whose ODKU assignment collides with a different row's unique index: MySQL skips the update and counts 1
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48770, 1, 'c0', 48770, 'c70@io', 'n0'), (48771, 2, 'c1', 48771, 'c71@io', 'n1');
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48770, 9, 'c9', 48770, 'c70@io', 'n0') ON DUPLICATE KEY UPDATE code = 48771;
SELECT ROW_COUNT() AS affected;
SELECT id, score, code, email FROM mvcc_boot.indexed WHERE id BETWEEN 48770 AND 48779 ORDER BY id;
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48770, 11, 'a', 48770, 'a70@io', 'n0'), (48772, 12, 'b', 48772, 'z72@io', 'n2') ON DUPLICATE KEY UPDATE score = VALUES(score);
SELECT ROW_COUNT() AS affected;
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48770, 13, 'd', 48770, 'c70@io', 'n4') ON DUPLICATE KEY UPDATE code = 48770, score = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, score, code, nick FROM mvcc_boot.indexed WHERE id BETWEEN 48770 AND 48779 ORDER BY id;
-- REPLACE of a row identical in every column but with two unique indexes present counts 2
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48773, 3, 'rr', 48773, 'r73@io', 'n3');
REPLACE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48773, 3, 'rr', 48773, 'r73@io', 'n3');
SELECT ROW_COUNT() AS affected;
REPLACE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48773, 3, 'rr', 48773, 'r73@io', 'n3');
SELECT ROW_COUNT() AS affected;
-- UPDATE/DELETE with ORDER BY/LIMIT on an exact-key plan must still honor the limit
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48630, 'la', 1), (48631, 'lb', 2), (48632, 'lc', 3);
UPDATE mvcc_boot.orders SET qty = qty + 100 WHERE id IN (48630, 48631, 48632) ORDER BY id DESC LIMIT 2;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639 ORDER BY id;
UPDATE mvcc_boot.orders SET qty = qty + 1 WHERE id IN (48630, 48631) ORDER BY id LIMIT 5;
SELECT ROW_COUNT() AS affected;
SELECT id, qty FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639 ORDER BY id;
UPDATE mvcc_boot.orders SET name = 'zz' WHERE id = 48632 ORDER BY id LIMIT 0;
SELECT ROW_COUNT() AS affected;
SELECT id, name FROM mvcc_boot.orders WHERE id = 48632;
UPDATE IGNORE mvcc_boot.orders SET qty = qty + 1 WHERE id IN (48630, 48631, 48632) ORDER BY id ASC LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT id, qty FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639 ORDER BY id;
DELETE FROM mvcc_boot.orders WHERE id IN (48631, 48632) ORDER BY id DESC LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT id FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639 ORDER BY id;
-- REPLACE on a keyless mvcc table behaves as a plain INSERT
REPLACE INTO mvcc_boot.heap (v) VALUES (48740);
SELECT ROW_COUNT() AS affected;
REPLACE INTO mvcc_boot.heap (v) VALUES (48740);
SELECT ROW_COUNT() AS affected;
REPLACE INTO mvcc_boot.heap (v) VALUES (48741), (48741), (48742);
SELECT ROW_COUNT() AS affected;
SELECT v, COUNT(*) AS c FROM mvcc_boot.heap WHERE v BETWEEN 48740 AND 48749 GROUP BY v ORDER BY v;
-- SELECT-sourced ODKU with a post-update unique collision behaves like the VALUES form
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48780, 1, 'a', 48780, 's80@io', 'n8'), (48781, 2, 'b', 48781, 's81@io', 'n9');
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) SELECT 48780, 7, 'z', 48780, 's80@io', 'n8' ON DUPLICATE KEY UPDATE code = 48781;
SELECT ROW_COUNT() AS affected;
SELECT id, score, code FROM mvcc_boot.indexed WHERE id BETWEEN 48780 AND 48799 ORDER BY id;
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) SELECT 48782, 9, 'n', 48782, 's82@io', 'n2' ON DUPLICATE KEY UPDATE code = 48781;
SELECT ROW_COUNT() AS affected;
INSERT IGNORE INTO mvcc_boot.indexed (id, score, tag, code, email, nick) SELECT CASE WHEN many.id = 1 THEN 48780 ELSE 48796 END, 9, 'k', CASE WHEN many.id = 1 THEN 48780 ELSE 48796 END, CONCAT('b', many.id, '@io'), CONCAT('b', many.id) FROM mvcc_boot.many WHERE many.id <= 2 ON DUPLICATE KEY UPDATE code = 48781;
SELECT ROW_COUNT() AS affected;
SELECT id, score, code FROM mvcc_boot.indexed WHERE id BETWEEN 48780 AND 48799 ORDER BY id;
-- the generated JSON default compares equal to the equivalent document
INSERT INTO mvcc_boot.dyn_defaults (id, v) VALUES (51070, 1);
SELECT id, js = CAST('[1,2]' AS JSON) AS is_default, JSON_LENGTH(js) AS jl, JSON_TYPE(js) AS jt FROM mvcc_boot.dyn_defaults WHERE id = 51070;
-- Multi-table UPDATE matching one row through two join rows counts and applies the row once
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48718, 'mm', 1);
UPDATE mvcc_boot.orders, mvcc_boot.pair SET orders.qty = orders.qty + 1 WHERE orders.id = 48718 AND pair.a = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, qty FROM mvcc_boot.orders WHERE id = 48718;
UPDATE mvcc_boot.orders, mvcc_boot.pair SET orders.name = 'zz' WHERE orders.id = 48718 AND pair.a = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 48718;
DELETE FROM mvcc_boot.orders WHERE id = 48718;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48770 AND 48779;
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51060 AND 51069;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48650 AND 48669;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48630 AND 48639;
DELETE FROM mvcc_boot.heap WHERE v BETWEEN 48740 AND 48749;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48780 AND 48799;
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51070 AND 51079;
SELECT COUNT(*) AS remaining FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;
-- exact-key UPDATE whose ORDER BY is a non-key column, an expression, or the composite range key
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48640 AND 48649;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48850 AND 48859;
DELETE FROM mvcc_boot.pair WHERE a = 1;
INSERT INTO mvcc_boot.pair (a, b, c) VALUES (1, 'x', 10), (1, 'y', 20);
INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (48640, 'q1', 4), (48641, 'q2', 2), (48642, 'q3', 3), (48643, 'q4', 1), (48644, 'q5', 5);
UPDATE mvcc_boot.orders SET name = CONCAT(name, '!') WHERE id IN (48640, 48641, 48642) ORDER BY qty DESC LIMIT 2;
SELECT ROW_COUNT() AS affected;
SELECT id, name FROM mvcc_boot.orders WHERE id IN (48640, 48641, 48642) ORDER BY id;
UPDATE mvcc_boot.orders SET name = CONCAT(name, '#') WHERE id IN (48640, 48641, 48642, 48643) ORDER BY qty * -1 LIMIT 1;
SELECT ROW_COUNT() AS affected;
DELETE FROM mvcc_boot.orders WHERE id IN (48640, 48641, 48642, 48643) ORDER BY qty LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id BETWEEN 48640 AND 48649 ORDER BY id;
UPDATE mvcc_boot.pair SET c = c + 100 WHERE a = 1 AND b IN ('x', 'y') ORDER BY b DESC LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT a, b, c FROM mvcc_boot.pair WHERE a = 1 ORDER BY b;
-- NULL sorts first ASC and last DESC when ORDER BY + LIMIT choose write rows on an indexed column
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (48850, 910, 'm', 48850, 'v50@io', 'v0'), (48851, 910, NULL, 48851, 'v51@io', 'v1'), (48852, 910, 'p', 48852, 'v52@io', 'v2');
DELETE FROM mvcc_boot.indexed WHERE score = 910 ORDER BY tag LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT id, tag FROM mvcc_boot.indexed WHERE id BETWEEN 48850 AND 48859 ORDER BY id;
-- cleanup and exact re-sync of everything touched
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48640 AND 48649;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48850 AND 48859;
DELETE FROM mvcc_boot.pair WHERE a = 1;
INSERT INTO mvcc_boot.pair (a, b, c) VALUES (1, 'x', 10), (1, 'y', 20);
SELECT COUNT(*) AS remaining FROM mvcc_boot.orders WHERE id BETWEEN 48640 AND 48649;
SELECT COUNT(*) AS pair_rows FROM mvcc_boot.pair WHERE a = 1;
-- Column-name case identity on mvcc: INSERT/ODKU/UPDATE written in a different case than the definitions
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48900 AND 48919;
INSERT INTO mvcc_boot.orders (ID, NAME, QTY) VALUES (48900, 'A', 1), (48901, 'B', 2);
SELECT ROW_COUNT() AS affected;
INSERT INTO mvcc_boot.orders (ID, NAME, QTY) VALUES (48900, 'X', 4) ON DUPLICATE KEY UPDATE QTY = VALUES(Qty) + Qty;
SELECT ROW_COUNT() AS affected;
SELECT ID, Name, QTY FROM mvcc_boot.orders WHERE id BETWEEN 48900 AND 48919 ORDER BY id;
UPDATE mvcc_boot.orders SET Qty = Qty + 1, QTY = Qty - 1 WHERE ID = 48901;
SELECT ROW_COUNT() AS affected;
UPDATE mvcc_boot.orders SET QTY = Qty * 2, NAME = CONCAT(Name, ':', Qty) WHERE ID = 48900;
SELECT ROW_COUNT() AS affected;
SELECT ID, Name, QTY FROM mvcc_boot.orders WHERE id BETWEEN 48900 AND 48919 ORDER BY id;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48900 AND 48919;
SELECT COUNT(*) AS orders_clean FROM mvcc_boot.orders WHERE id BETWEEN 48900 AND 48919;

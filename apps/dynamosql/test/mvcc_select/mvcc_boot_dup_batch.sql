USE mvcc_boot;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48650 AND 48669;
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51060 AND 51069;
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
DELETE FROM mvcc_boot.dyn_defaults WHERE id BETWEEN 51060 AND 51069;
DELETE FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;
DELETE FROM mvcc_boot.indexed WHERE id BETWEEN 48650 AND 48669;
SELECT COUNT(*) AS remaining FROM mvcc_boot.orders WHERE id BETWEEN 48600 AND 48619;

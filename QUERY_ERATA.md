# Query errata

Query results that DynamoSQL does not match with MySQL 8.4, where DynamoSQL is correct or where no single answer exists.

## Non-deterministic column choice

MySQL picks a value from one row of each group for a non-aggregated column. The choice is not defined by SQL, and it is not consistent across queries, plans, or versions. DynamoSQL picks a different row. A query that depends on that choice produces different non-determinism on each engine, so it cannot be expected to match.

- `SELECT comment, other, SUM(other) AS t FROM _dynamodb.foo WHERE id LIKE 'win%' GROUP BY comment;` on rows win1 (test, 100), win2 (test, 200), win3 (test, 300), win4 (other, 150): MySQL returns `other = 100` for `test`. DynamoSQL returns `other = 200`.
- `SELECT comment, SUM(other) OVER () AS s, other FROM _dynamodb.foo WHERE id LIKE 'win%' GROUP BY comment;` on the same rows: MySQL returns `s = 250`. DynamoSQL returns `s = 350`, because the window sums the representative `other` values that DynamoSQL chose.

`ANY_VALUE()` has the same property. It returns an arbitrary value from the group, and the caller cannot control which one. `ANY_VALUE()` is not supported yet (see `FUNCTIONS.md`).

## AVG precision

`AVG()` returns a NEWDECIMAL on both engines. The column type matches MySQL. The value differs in precision:

- `SELECT AVG(v) AS a FROM w;` on values 10, 20, 5 and a NULL: MySQL returns `11.6666666667`. DynamoSQL returns `11.666666666666666`, the full double.

DynamoSQL keeps the double from the calculation and never converts it to a string and back. The extra digits are intentional. The same applies to `AVG(v) OVER ()`.

## Last bit of DOUBLE results

The last bit of a DOUBLE result is not reliable across environments. The same expression can differ by one unit in the last place depending on the exact MySQL version, the Node.js version, and the CPU. Both engines compute the value with a libm or V8 routine, and those routines do not always agree in the final bit.

- `SELECT SIN(-2.5) AS r;`: MySQL returns `-0.5984721441039565`. DynamoSQL returns `-0.5984721441039564` in the same environment.
- `SELECT RADIANS(-3) AS r;`: MySQL returns `-0.05235987755982989`. DynamoSQL returns `-0.05235987755982988`.

## Lock function placement

`GET_LOCK()`, `RELEASE_LOCK()`, `IS_FREE_LOCK()`, `IS_USED_LOCK()`, and `RELEASE_ALL_LOCKS()` are supported only in the select list of a SELECT. MySQL accepts them in WHERE, HAVING, and other clauses. DynamoSQL raises `ER_FEATURE_UNSUPPORTED` when it evaluates a lock call in those positions.

- `SELECT a FROM t WHERE GET_LOCK('x', 0) = 1;`: MySQL runs the query. DynamoSQL returns `ER_FEATURE_UNSUPPORTED`.
- `SELECT id FROM t ORDER BY GET_LOCK('x', 0), id;`: MySQL runs the query. DynamoSQL returns `ER_FEATURE_UNSUPPORTED` once the sort compares rows.

## IS_USED_LOCK holder id

`IS_USED_LOCK()` returns the holder's `CONNECTION_ID()`, as in MySQL. DynamoSQL connection ids come from a per-process counter, so they are not MySQL server ids, and two processes that share locks can report the same id for different holders.

## Case mapping and multi-character expansions

`UPPER()` and `LOWER()` are a known design limitation and will not be fixed.

MySQL maps case one character to one character. JavaScript's `toUpperCase()` and `toLowerCase()` use full Unicode mappings, which can expand one character into several.

- `SELECT UPPER("ß") AS u, LOWER("İ") AS w;`: MySQL returns `'ß'` and `'i'`. DynamoSQL returns `'SS'` and `'i̇'` (two code points).

The entries below are differences whose handling is not yet decided. DynamoSQL's current output for them may change.

### Collation-based comparison with multi-character weights (undecided)

Under `utf8mb4_0900_ai_ci`, MySQL gives `ß` the same weight as `ss`. DynamoSQL compares one code point at a time, so it does not expand `ß`, and it compares strings with `localeCompare` in `stringCompare`, which has different results.

- `SELECT POSITION('ss' IN 'ß' COLLATE utf8mb4_0900_ai_ci) AS r;` (also `LOCATE('ss', 'ß' COLLATE ...)` and `INSTR('ß' COLLATE ..., 'ss')`): MySQL returns `1`. DynamoSQL returns `0`.
- `SELECT 'ß' COLLATE utf8mb4_0900_ai_ci = 'ss' AS r;`: MySQL and DynamoSQL both return `1`. This is listed because the `=` operator agrees, unlike the search functions above.
- `SELECT STRCMP('ß' COLLATE utf8mb4_0900_ai_ci, 'ss') AS r;`: MySQL returns `0`. DynamoSQL returns `1`.
- `SELECT FIELD('ß' COLLATE utf8mb4_0900_ai_ci, 'ss') AS r;`: MySQL returns `1`. DynamoSQL returns `0`.
- `SELECT FIELD('ss', 'ß' COLLATE utf8mb4_0900_ai_ci) AS r;`: MySQL and DynamoSQL both return `0`.

### Accent folding in comparison (agrees with MySQL)

These results match MySQL.

- `SELECT 'é' COLLATE utf8mb4_0900_ai_ci = 'e' AS r;`: both return `1`.
- `SELECT 'ﬁ' COLLATE utf8mb4_0900_ai_ci = 'fi' AS r;`: both return `1`.
- `SELECT POSITION('é' IN 'E' COLLATE utf8mb4_0900_ai_ci) AS r;`: both return `0`.

### SOUNDEX on non-ASCII letters (undecided)

MySQL keeps the first character when it is not an ASCII letter. DynamoSQL converts it to the ASCII letter.

- `SELECT SOUNDEX('ß') AS r;`: MySQL returns `'ß000'`. DynamoSQL returns `'S000'`.
- `SELECT SOUNDEX('ǅ') AS r;`: MySQL returns `'ǅ000'`. DynamoSQL returns `'Ǆ000'`.

## JSON integers outside the safe range (won't fix)

DynamoSQL holds JSON numbers as JavaScript doubles. Integers beyond ±2^53 − 1 (`Number.MAX_SAFE_INTEGER`) lose precision when JSON text is parsed. MySQL keeps them exactly.

- `INSERT INTO t (doc) VALUES ('9007199254740993'); SELECT CAST(doc AS CHAR) FROM t;`: MySQL returns `'9007199254740993'`. DynamoSQL returns `'9007199254740992'`.
- `SELECT JSON_VALUE('{"x":18446744073709551615}', '$.x' RETURNING UNSIGNED) AS v;`: MySQL returns `18446744073709551615`. DynamoSQL returns `NULL`.

## JSON_STORAGE_SIZE value (won't fix)

`JSON_STORAGE_SIZE()` will not match MySQL and cannot match it. MySQL reports the size of its internal binary JSON format. DynamoSQL does not use that format, so it returns the length of the serialized JSON text. The column type matches.

- `SELECT JSON_STORAGE_SIZE('{"a":1}') AS s;`: MySQL returns `13`. DynamoSQL returns `7`.
- `SELECT JSON_STORAGE_SIZE(JSON_ARRAY(1, 2)) AS s;`: MySQL returns `11`. DynamoSQL returns `5`.

## JSON comparison and ordering

DynamoSQL compares JSON values with one rule set, the JSON comparison rules in the MySQL manual, in every context: comparison operators, `IN`, `BETWEEN` (as `>= AND <=`), simple `CASE` (as `=`), `ORDER BY`, `MIN`, and `MAX`. MySQL documents `BETWEEN` as unsupported with JSON values. It applies numeric or text conversion to JSON operands in `BETWEEN` and simple `CASE`, so those two constructs can disagree with its own `>=`, `<=`, and `=`.

- `SELECT CAST('true' AS JSON) BETWEEN 1 AND 10 AS a;`: MySQL returns `1`. DynamoSQL returns `0`, the same as `CAST('true' AS JSON) >= 1 AND CAST('true' AS JSON) <= 10`.
- `SELECT CAST('"x"' AS JSON) BETWEEN '"a"' AND '"z"' AS a;`: MySQL returns `1`. DynamoSQL returns `0`, the same as `CAST('"x"' AS JSON) >= '"a"' AND CAST('"x"' AS JSON) <= '"z"'`.
- `SELECT CASE CAST('null' AS JSON) WHEN 0 THEN 'zero' ELSE 'other' END AS a;`: MySQL returns `'zero'`. DynamoSQL returns `'other'`, the same as `CAST('null' AS JSON) = 0`.

MySQL does not define a sort order for JSON arrays and objects. Its `ORDER BY` and `MIN`/`MAX` can disagree with each other, and its descending order is not always the reverse of its ascending order. DynamoSQL orders arrays element by element, then by length, and orders objects by their sorted keys and values.

- `SELECT id FROM t ORDER BY doc, id;`, where `doc` holds `[1,2]`, `[2]`, and `[]` in rows 1 to 3: MySQL returns ids 3, 2, 1. DynamoSQL returns ids 3, 1, 2.

## Rounding DOUBLE ties

DynamoSQL rounds DOUBLE values with JavaScript's `Math.round`, which sends a value exactly halfway between two integers toward positive infinity. MySQL has no specified rounding rule for DOUBLE values. It uses the C library's rounding, so the result for a tie depends on the platform; most C libraries round a tie to the nearest even integer. Rounding of DECIMAL values matches MySQL: ties round away from zero.

This affects `ROUND()`, `CAST(... AS SIGNED)`, `HEX()`, and any other conversion of a DOUBLE to an integer.

- `SELECT CAST(2.5e0 AS SIGNED) AS a;`: MySQL returns `2` on a typical Linux build. DynamoSQL returns `3`.
- `SELECT ROUND(-1.5e0) AS a;`: MySQL returns `-2` on a typical Linux build. DynamoSQL returns `-1`.
- `SELECT ROUND(2.5) AS a;` (DECIMAL): both return `3`.

## Nested CAST to DOUBLE then SIGNED

MySQL truncates when a `CAST(... AS DOUBLE)` result is cast directly to an integer type, but it rounds every other DOUBLE value. DynamoSQL rounds all DOUBLE values.

- `SELECT CAST(CAST(3.7 AS DOUBLE) AS SIGNED) AS a;`: MySQL returns `3`. DynamoSQL returns `4`, the same as MySQL's result for `CAST(3.7e0 AS SIGNED)` and `CAST(CAST(3.7 AS DOUBLE) + 0 AS SIGNED)`.

## PI() display precision

MySQL shows `PI()` with 6 decimal places in the text protocol, because the result field has `decimals` 6. The value is still the full double. Other DOUBLE results print full precision. DynamoSQL treats `PI()` as a plain DOUBLE and returns the full value, so it does not reproduce the 6-place display.

- `SELECT PI();`: MySQL returns `3.141593`. DynamoSQL returns `3.141592653589793`.

## DOUBLE and FLOAT precision and scale

`DOUBLE(M,D)` and `FLOAT(M,D)` are deprecated in MySQL 8.4. DynamoSQL ignores the precision, scale and display width of DOUBLE and FLOAT, including the display width of computed DOUBLE results: every DOUBLE is a plain DOUBLE and every FLOAT is a plain FLOAT.

## COLLATE errors in branches that are never evaluated

DynamoSQL does not compile an operand that a constant condition makes unreachable, such as the right side of `0 AND x` or an unselected `IF` arm. MySQL checks every `COLLATE` clause in the statement before it runs, so it raises `ER_COLLATION_CHARSET_MISMATCH` even for an operand that is never evaluated. DynamoSQL raises the error only when it compiles the operand.

- `SELECT 1 WHERE 0 AND 'b' COLLATE latin1_bin = 'x';`: MySQL returns `ER_COLLATION_CHARSET_MISMATCH`. DynamoSQL returns an empty result.
- `SELECT 'b' COLLATE latin1_bin = 'x';`: both return `ER_COLLATION_CHARSET_MISMATCH`.

## ADDTIME and SUBTIME with string arguments

When the first argument of `ADDTIME` or `SUBTIME` is a string (`CHAR` or `VARCHAR`), the result is a string, and MySQL chooses its fraction width from the computed value: six digits when the result has a nonzero fraction, none otherwise. The result type does not say which case applies, so DynamoSQL cannot reproduce that choice. It prints six digits when either argument has a fraction, and none when neither does. The two agree except when fractional arguments sum to a whole second.

- `SELECT ADDTIME('00:00:01.5', '00:00:00.25') AS a;`: both return `00:00:01.750000`.
- `SELECT ADDTIME('00:00:01', '00:00:01') AS a;`: both return `00:00:02`.
- `SELECT ADDTIME('00:00:01.5', '00:00:01.5') AS a;`: MySQL returns `00:00:03`. DynamoSQL returns `00:00:03.000000`.

Cast the arguments to `TIME(n)` or `DATETIME(n)` to avoid the difference. Both engines then use the argument's scale: `ADDTIME(CAST('00:00:01.5' AS TIME(1)), '00:00:01.5')` returns `00:00:03.0` on both.

## Transactions opened by reads under autocommit=0

With `autocommit=0`, any statement that reads a table opens a transaction. This includes queries on `information_schema` and `performance_schema`, `SHOW CREATE TABLE`, and `DESCRIBE`. MySQL opens no transaction for some of these statements. The only visible difference is the `IN_TRANS` server status flag, which DynamoSQL reports as set after such a read. The committed data and query results match MySQL.

`performance_schema` remains a live view. A query on it reads the current state of the server and does not take a snapshot when the transaction opens.

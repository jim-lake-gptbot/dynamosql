-- User variables - SET and SELECT
SET @myvar = 10;
SELECT @myvar AS result;
SET @myvar = 20;
SELECT @myvar AS result;
SET @myvar = 2.0;
SELECT @myvar AS result;
SET @myvar = 2.5;
SELECT @myvar AS result;
SET @myvar = "1"/2;
SELECT @myvar AS result;
SET @myvar = NOW();
SELECT @myvar AS ignore_seconds;
SET @myvar = CURDATE();
SELECT @myvar AS ignore_seconds;
SET @myvar = CURTIME();
SELECT @myvar AS ignore_seconds;
SET @str = "hello";
SELECT @str AS result;
SET @null_var = NULL;
SELECT @null_var AS result;

-- Multiple variables
SET @a = 1, @b = 2, @c = 3;
SELECT @a AS a, @b AS b, @c AS c;

-- Variables in expressions
SET @x = 10;
SELECT @x + 5 AS result;
SELECT @x * 2 AS result;
SELECT @x - 3 AS result;

SET @name = "test";
SELECT CONCAT(@name, " value") AS result;

SET @bigname = 222222222222222222;
SELECT @bigname AS result;

-- Variables in calculations
SET @base = 100;
SET @multiplier = 2;
SELECT @base * @multiplier AS result;

-- Undefined variables (should be NULL)
SELECT @undefined_var AS result;

-- SET with SELECT subquery
USE _dynamodb;
SET @result = (SELECT 42);
SELECT @result AS value;

-- System variables
SET @@session.time_zone = "+00:00";
SELECT @@time_zone AS tz;

SET @@session.collation_connection = "utf8mb4_general_ci";
SELECT @@collation_connection AS collation;

SET @@session.div_precision_increment = 8;
SELECT @@div_precision_increment AS div_prec;

SET @@session.sql_mode = "STRICT_TRANS_TABLES";
SELECT @@sql_mode AS mode;

SET @@session.timestamp = 1234567890;
SELECT @@timestamp AS ts;

SET @@session.last_insert_id = 999;
SELECT @@last_insert_id AS last_id;

SET @@session.insert_id = 888;
SELECT @@insert_id AS ins_id;

-- Global variables
SET @orig_tz = @@global.time_zone, @orig_coll = @@global.collation_connection, @orig_div = @@global.div_precision_increment, @orig_mode = @@global.sql_mode;
SET @@global.time_zone = "+00:00";
SELECT @@global.time_zone AS tz;
SET @@global.time_zone = @orig_tz;

SET @@global.collation_connection = "utf8mb4_general_ci";
SELECT @@global.collation_connection AS collation;
SET @@global.collation_connection = @orig_coll;

SET @@global.div_precision_increment = 10;
SELECT @@global.div_precision_increment AS div_prec;
SET @@global.div_precision_increment = @orig_div;

SET @@global.sql_mode = "TRADITIONAL";
SET @@global.sql_mode = "STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION";
SET @@global.sql_mode = @orig_mode;

SELECT @@global.system_time_zone IS NOT NULL AS has_system_tz;

-- Read-only and fixed server settings
SELECT @@lower_case_table_names AS lctn;
SELECT LENGTH(@@default_storage_engine) > 1 AS engine;
SELECT @@have_profiling AS profiling;
SET @v_true = TRUE;
SELECT @v_true AS result;
SET @v_dec = 1.25;
SELECT @v_dec AS result;
SET @v_str = 'abcdef';
SELECT @v_str AS result;

SET time_zone = 'SYSTEM';
SELECT @@time_zone AS tz, UNIX_TIMESTAMP(FROM_UNIXTIME(0)) AS epoch_roundtrip;
SET time_zone = '+00:00';
SET time_zone = 'system';
SELECT @@time_zone AS tz, CONVERT_TZ('2020-06-01 12:00:00', 'system', '+01:00') AS a, CONVERT_TZ('2020-06-01 12:00:00', '+01:00', 'SYSTEM') AS b;
SET time_zone = '+00:00';

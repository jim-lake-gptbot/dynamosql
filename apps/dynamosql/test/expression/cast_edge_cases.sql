-- Test CAST with partial number strings (not in cast.sql)
SELECT CAST("123abc" AS SIGNED) AS partial_number;
SELECT CAST("" AS SIGNED) AS empty_string;

-- Test CAST with large numbers (not in cast.sql)
SELECT CAST("999999999999" AS SIGNED) AS large_number;
SELECT CAST("-999999999999" AS SIGNED) AS large_negative;

-- Test CAST with decimal truncation (not in cast.sql)
SELECT CAST("123.999" AS SIGNED) AS decimal_truncate2;
SELECT CAST("-123.456" AS SIGNED) AS negative_decimal;

-- Test CAST with leap year (not in cast.sql)
SELECT CAST("2024-02-29 12:00:00" AS DATETIME) AS leap_year;

-- Test CAST with invalid datetime (not in cast.sql)
SELECT CAST("invalid" AS DATETIME) AS invalid_datetime;
SELECT CAST("2024-13-01" AS DATE) AS invalid_month;
SELECT CAST("2025-02-29" AS DATE) AS non_leap_day;
SELECT CAST("2025-02-30" AS DATE) AS invalid_day;
SELECT CAST("2025-04-31 10:00:00" AS DATETIME) AS invalid_day_datetime;
SELECT CAST(20250230 AS DATE) AS invalid_day_number;
SELECT CAST("2025-01-011" AS DATE) AS padded_day;
SELECT CAST("2025-001-01" AS DATE) AS padded_month;
SELECT CAST("2025-01-011 10:00:00" AS DATETIME) AS padded_day_datetime;
SELECT CAST("2025-01-01x" AS DATE) AS trailing_text;
SELECT CAST("2025-01-01 10:00:00x" AS DATETIME) AS trailing_text_datetime;

SELECT CAST(CAST("23:59:59.999999" AS TIME(6)) AS TIME(1)) AS result;
SELECT CAST(CAST("23:59:59.999999" AS TIME(6)) AS TIME) AS result;
SELECT CAST("23:59:59.999999999" AS TIME(6)) AS result;
SELECT CAST("23:59:59.99999" AS TIME(6)) AS result;
SELECT CAST("23:59:59.99999" AS TIME(0)) AS result;
SELECT CAST("23:59:59.99999" AS TIME) AS result;

-- Invalid TIME minute and second components must not carry into larger units
SELECT CAST('10:61:00' AS TIME) AS time_bad_minute;
SELECT CAST('10:00:61' AS TIME) AS time_bad_second;
SELECT CAST('10:60:00' AS TIME) AS time_minute_60;
SELECT CAST('10:00:60' AS TIME) AS time_second_60;
SELECT CAST('10:61' AS TIME) AS time_bad_minute_only;
SELECT CAST('-10:61:00' AS TIME) AS time_negative_bad_minute;
SELECT CAST('1 10:61:00' AS TIME) AS time_day_bad_minute;
SELECT CAST('10:61:00.5' AS TIME(3)) AS time_bad_minute_fsp3;
SELECT CAST('10:61:00.5' AS TIME(0)) AS time_bad_minute_fsp0;
SELECT CAST('106100' AS TIME) AS time_compact_bad_minute;
SELECT CAST('105960' AS TIME) AS time_compact_bad_second;
SELECT CAST(106100 AS TIME) AS time_compact_number_bad_minute;
SELECT CAST(1061.5 AS TIME) AS time_compact_decimal_bad_second;
SELECT TIME('10:61:00') AS time_fn_bad_minute;
SELECT TIME('10:00:61') AS time_fn_bad_second;
SELECT TIME('106100') AS time_fn_compact_bad_minute;
SELECT '10:61:00' = '11:01:00' AS time_string_compare;
SELECT TIME('10:61:00') = TIME('11:01:00') AS time_fn_compare;

-- Legal TIME forms that must keep working
SELECT CAST(10.5 AS TIME) AS time_compact_decimal_ok;
SELECT CAST('25:00:00' AS TIME) AS time_hours_over_24;
SELECT CAST('1 10:00:00' AS TIME) AS time_day_prefixed;
SELECT CAST('-10:01:00' AS TIME) AS time_negative_valid;
SELECT CAST('839:00:00' AS TIME) AS time_overflow_clamp;
SELECT CAST('838:60:00' AS TIME) AS time_max_hours_bad_minute;
SELECT CAST('235959' AS TIME) AS time_compact_valid;

-- Negative numeric TIME values negate the absolute hhmmss value
SELECT CAST(-106100 AS TIME) AS time_neg_bad_minute;
SELECT CAST(-105960 AS TIME) AS time_neg_bad_second;
SELECT CAST(-1061.5 AS TIME) AS time_neg_decimal_bad_second;
SELECT CAST(-10.5 AS TIME) AS time_neg_decimal_rounds;
SELECT CAST(-235959 AS TIME) AS time_neg_compact_valid;
SELECT CAST(-1 AS TIME) AS time_neg_one_second;
SELECT CAST(-100 AS TIME) AS time_neg_one_minute;
SELECT CAST(-1000000 AS TIME) AS time_neg_100_hours;
SELECT CAST(-8385959 AS TIME) AS time_neg_max;
SELECT CAST(-0.4 AS TIME) AS time_neg_rounds_to_zero;
SELECT CAST(-59.5 AS TIME) AS time_neg_rounds_carry;
SELECT CAST('-106100' AS TIME) AS time_neg_string_bad_minute;
SELECT CAST('-10.5' AS TIME) AS time_neg_string_decimal;
SELECT TIME(-106100) AS time_fn_neg_bad_minute;
SELECT TIME(-10.5) AS time_fn_neg_decimal;

-- Out-of-range numeric TIME hours give NULL in CAST and TIME, compact strings still clamp
SELECT CAST(8390000 AS TIME) AS time_pos_overflow;
SELECT CAST(-8390000 AS TIME) AS time_neg_overflow;
SELECT TIME(8390000) AS time_fn_pos_overflow;
SELECT CAST('8390000' AS TIME) AS time_string_overflow;
SELECT CAST('-8390000' AS TIME) AS time_neg_string_overflow;
SELECT CAST(8385959.5 AS TIME) AS time_pos_rounds_to_max;

-- Test CAST AS UNSIGNED with negative and overflow values
SELECT CAST("-1" AS UNSIGNED) AS unsigned_negative_string;
SELECT CAST(-1.5 AS UNSIGNED) AS unsigned_negative_decimal;
SELECT CAST(-1e0 AS UNSIGNED) AS unsigned_negative_double;
SELECT CAST("18446744073709551615" AS UNSIGNED) AS unsigned_max;
SELECT CAST("18446744073709551616" AS UNSIGNED) AS unsigned_overflow_string;
SELECT CAST("-9223372036854775809" AS UNSIGNED) AS unsigned_below_signed_min;
SELECT CAST(-9223372036854775809 AS UNSIGNED) AS unsigned_below_signed_min_literal;
SELECT CAST("123abc" AS UNSIGNED) AS unsigned_partial_number;
SELECT CAST(" 42 " AS UNSIGNED) AS unsigned_padded;
SELECT CAST("1e3" AS UNSIGNED) AS unsigned_exponent_string;

-- Test CAST AS SIGNED with integer literals beyond the signed range
SELECT CAST(9223372036854775808 AS SIGNED) AS signed_literal_wraps;
SELECT CAST(18446744073709551615 AS SIGNED) AS signed_literal_max_wraps;
SELECT CAST(18446744073709551616 AS SIGNED) AS signed_literal_clamps;
SELECT CAST(-9223372036854775809 AS SIGNED) AS signed_literal_below_min;

-- Test CAST AS SIGNED with strings beyond the signed range
SELECT CAST("9223372036854775808" AS SIGNED) AS signed_string_wraps;
SELECT CAST("18446744073709551615" AS SIGNED) AS signed_string_max_wraps;
SELECT CAST("18446744073709551616" AS SIGNED) AS signed_string_above_uint_max_wraps;
SELECT CAST("-9223372036854775809" AS SIGNED) AS signed_string_below_min;
SELECT CAST("-99999999999999999999999" AS SIGNED) AS signed_string_far_below_min;
SELECT CAST("99999999999999999999999" AS SIGNED) AS signed_string_far_above_max;

-- Test CAST AS SIGNED with DOUBLE and DECIMAL values beyond the signed range
SELECT CAST(1e30 AS SIGNED) AS signed_double_clamps;
SELECT CAST(9223372036854775808e0 AS SIGNED) AS signed_double_at_min_boundary;
SELECT CAST(18446744073709551616e0 AS SIGNED) AS signed_double_above_uint_max;
SELECT CAST(-9223372036854775809e0 AS SIGNED) AS signed_double_below_min;
SELECT CAST(18446744073709551615.4 AS SIGNED) AS signed_decimal_clamps;
SELECT CAST(9223372036854775808.5 AS SIGNED) AS signed_decimal_clamps_above_max;
SELECT CAST(-9223372036854775808.5 AS SIGNED) AS signed_decimal_rounds_to_min;
SELECT CAST(-123456789012345678901234567890.0 AS SIGNED) AS signed_decimal_clamps_below_min;

-- Binary (hex / _binary) operands cast to temporal types are read as their text
SELECT CAST(x'30313A3030' AS TIME) AS binary_time;
SELECT CAST(x'30313A30303A3030' AS TIME) AS binary_time_full;
SELECT CAST(x'323032302D30312D3032' AS DATE) AS binary_date;
SELECT CAST(x'323032302D30312D3032' AS DATETIME) AS binary_datetime;
SELECT CAST(x'323335393539' AS TIME) AS binary_compact;
SELECT TIME(x'30313A3030') AS binary_time_fn;
SELECT CAST(_binary'2020-01-02' AS DATE) AS binarytag_date;
SELECT CAST(_binary'01:00' AS TIME) AS binarytag_time;
SELECT CAST(x'7A7A' AS TIME) AS binary_invalid_time;
SELECT CAST(x'7A7A' AS DATE) AS binary_invalid_date;
SELECT CAST(x'39393A39393A3939' AS TIME) AS binary_time_over;
SELECT CAST(x'' AS TIME) AS binary_empty_time;

-- Test CAST AS UNSIGNED with integer literals, strings, DOUBLE, and DECIMAL beyond the range
SELECT CAST(-1 AS UNSIGNED) AS unsigned_literal_negative_one;
SELECT CAST(-9223372036854775808 AS UNSIGNED) AS unsigned_literal_signed_min;
SELECT CAST(18446744073709551616 AS UNSIGNED) AS unsigned_literal_clamps;
SELECT CAST("-1" AS UNSIGNED) AS unsigned_string_negative_one;
SELECT CAST("18446744073709551616" AS UNSIGNED) AS unsigned_string_clamps;
SELECT CAST(1e30 AS UNSIGNED) AS unsigned_double_clamps;
SELECT CAST(9223372036854775808e0 AS UNSIGNED) AS unsigned_double_at_signed_boundary;
SELECT CAST(-9223372036854775809e0 AS UNSIGNED) AS unsigned_double_below_min;
SELECT CAST(18446744073709551615.4 AS UNSIGNED) AS unsigned_decimal_clamps;
SELECT CAST(-123456789012345678901234567890.0 AS UNSIGNED) AS unsigned_decimal_clamps_below_min;

-- JSON operand casts follow MySQL JSON-to-SQL rules (SELECT never errors, invalid forms are NULL)
SELECT CAST(CAST('123' AS JSON) AS SIGNED) AS json_num_to_signed;
SELECT CAST(CAST('123' AS JSON) AS DECIMAL(10,2)) AS json_num_to_decimal;
SELECT CAST(CAST('123' AS JSON) AS DATE) AS json_num_to_date;
SELECT CAST(CAST('123' AS JSON) AS TIME) AS json_num_to_time;
SELECT CAST(CAST('123' AS JSON) AS DATETIME) AS json_num_to_datetime;
SELECT CAST(CAST('true' AS JSON) AS SIGNED) AS json_true_to_signed;
SELECT CAST(CAST('true' AS JSON) AS DECIMAL(10,2)) AS json_true_to_decimal;
SELECT CAST(CAST('true' AS JSON) AS TIME) AS json_true_to_time;
SELECT CAST(CAST('null' AS JSON) AS SIGNED) AS json_null_to_signed;
SELECT CAST(CAST('null' AS JSON) AS DATE) AS json_null_to_date;
SELECT CAST(CAST('null' AS JSON) AS CHAR) AS json_null_to_char;
SELECT CAST(CAST('""' AS JSON) AS CHAR) AS json_empty_to_char;
SELECT CAST(CAST('"x"' AS JSON) AS CHAR) AS json_str_to_char;
SELECT CAST(CAST('123' AS JSON) AS CHAR) AS json_num_to_char;
SELECT CAST(CAST('1.5' AS JSON) AS CHAR) AS json_frac_to_char;
SELECT CAST(CAST('"2020-01-02"' AS JSON) AS DATE) AS json_date_str_to_date;
SELECT CAST(CAST('"20200102"' AS JSON) AS DATE) AS json_compact_str_to_date;
SELECT CAST(CAST('"20200102"' AS JSON) AS DATETIME) AS json_compact_str_to_datetime;
SELECT CAST(CAST('"2020-01-02 03:04:05"' AS JSON) AS DATE) AS json_dt_str_to_date;
SELECT CAST(CAST('"10:30:00"' AS JSON) AS TIME) AS json_time_str_to_time;
SELECT CAST(CAST('"1 10:30:00"' AS JSON) AS TIME) AS json_day_str_to_time;
SELECT CAST(CAST('"123"' AS JSON) AS TIME) AS json_str_num_to_time;
SELECT CAST(CAST('"106100"' AS JSON) AS TIME) AS json_compact_str_to_time;
SELECT CAST(CAST('"2020-01-02"' AS JSON) AS TIME) AS json_date_str_to_time;
SELECT CAST(CAST('"2025-02-30"' AS JSON) AS DATE) AS json_bad_date_str_to_date;
SELECT CAST(CAST('"839:00:00"' AS JSON) AS TIME) AS json_time_overflow_to_time;
SELECT CAST(CAST('"123"' AS JSON) AS SIGNED) AS json_str_num_to_signed;
SELECT CAST(CAST('"123abc"' AS JSON) AS SIGNED) AS json_str_partial_to_signed;

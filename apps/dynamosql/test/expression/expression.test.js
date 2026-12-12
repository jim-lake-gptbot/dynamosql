const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Expression', function () {
  runTests(
    'binary_expression.sql',
    path.join(__dirname, 'binary_expression.sql'),
    { verify_field_types: true }
  );
  runTests(
    'unary_expression.sql',
    path.join(__dirname, 'unary_expression.sql'),
    { verify_field_types: true }
  );
  runTests('date.sql', path.join(__dirname, 'date.sql'), {
    verify_field_types: true,
  });
  runTests('date_error.sql', path.join(__dirname, 'date_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests(
    'temporal_literal.sql',
    path.join(__dirname, 'temporal_literal.sql'),
    { verify_field_types: true }
  );
  runTests(
    'temporal_literal_error.sql',
    path.join(__dirname, 'temporal_literal_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('interval.sql', path.join(__dirname, 'interval.sql'), {
    verify_field_types: true,
  });
  runTests('string.sql', path.join(__dirname, 'string.sql'), {
    verify_field_types: true,
  });
  runTests('precedence.sql', path.join(__dirname, 'precedence.sql'), {
    verify_field_types: true,
  });
  runTests('functions.sql', path.join(__dirname, 'functions.sql'), {
    verify_field_types: true,
  });
  runTests('functions_error.sql', path.join(__dirname, 'functions_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests(
    'math_overflow_error.sql',
    path.join(__dirname, 'math_overflow_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_default.sql',
    path.join(__dirname, 'function_default.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_default_error.sql',
    path.join(__dirname, 'function_default_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_space_repeat_types.sql',
    path.join(__dirname, 'function_space_repeat_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'json_arithmetic_types.sql',
    path.join(__dirname, 'json_arithmetic_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'unix_timestamp_types.sql',
    path.join(__dirname, 'unix_timestamp_types.sql'),
    { verify_field_types: true }
  );
  runTests('hex_numeric.sql', path.join(__dirname, 'hex_numeric.sql'), {
    verify_field_types: true,
  });
  runTests(
    'binary_string_functions.sql',
    path.join(__dirname, 'binary_string_functions.sql'),
    { verify_field_types: true }
  );
  runTests('cast.sql', path.join(__dirname, 'cast.sql'), {
    verify_field_types: true,
  });
  runTests('cast_error.sql', path.join(__dirname, 'cast_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('cast_edge_cases.sql', path.join(__dirname, 'cast_edge_cases.sql'), {
    verify_field_types: true,
  });
  runTests('cast_round.sql', path.join(__dirname, 'cast_round.sql'), {
    verify_field_types: true,
  });
  runTests(
    'cast_round_error.sql',
    path.join(__dirname, 'cast_round_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('temporal_round.sql', path.join(__dirname, 'temporal_round.sql'), {
    verify_field_types: true,
  });
  runTests(
    'temporal_round_error.sql',
    path.join(__dirname, 'temporal_round_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('datetime.sql', path.join(__dirname, 'datetime.sql'), {
    verify_field_types: true,
  });
  runTests('datetime_error.sql', path.join(__dirname, 'datetime_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('variables.sql', path.join(__dirname, 'variables.sql'), {
    verify_field_types: true,
  });
  runTests('variables_error.sql', path.join(__dirname, 'variables_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('select_into.sql', path.join(__dirname, 'select_into.sql'), {
    verify_field_types: true,
  });
  runTests(
    'select_into_error.sql',
    path.join(__dirname, 'select_into_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'user_variable_collation.sql',
    path.join(__dirname, 'user_variable_collation.sql'),
    { verify_field_types: true }
  );
  runTests(
    'user_variable_collation_error.sql',
    path.join(__dirname, 'user_variable_collation_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('set_statements.sql', path.join(__dirname, 'set_statements.sql'), {
    verify_field_types: true,
  });
  runTests('operators.sql', path.join(__dirname, 'operators.sql'), {
    verify_field_types: true,
  });
  runTests('like_column.sql', path.join(__dirname, 'like_column.sql'), {
    verify_field_types: true,
  });
  runTests('like_escape.sql', path.join(__dirname, 'like_escape.sql'), {
    verify_field_types: true,
  });
  runTests(
    'like_escape_error.sql',
    path.join(__dirname, 'like_escape_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests('tuple_compare.sql', path.join(__dirname, 'tuple_compare.sql'), {
    verify_field_types: true,
  });
  runTests(
    'tuple_compare_error.sql',
    path.join(__dirname, 'tuple_compare_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('null_handling.sql', path.join(__dirname, 'null_handling.sql'), {
    verify_field_types: true,
  });
  runTests(
    'literal_column_names.sql',
    path.join(__dirname, 'literal_column_names.sql'),
    { verify_field_types: true }
  );
  runTests(
    'literal_column_names_empty.sql',
    path.join(__dirname, 'literal_column_names_empty.sql'),
    { verify_field_types: true }
  );
  runTests('timezone.sql', path.join(__dirname, 'timezone.sql'), {
    verify_field_types: true,
  });
  runTests('new_functions.sql', path.join(__dirname, 'new_functions.sql'), {
    verify_field_types: true,
  });
  runTests('aggregate_funcs.sql', path.join(__dirname, 'aggregate_funcs.sql'), {
    verify_field_types: true,
  });
  runTests('string_funcs.sql', path.join(__dirname, 'string_funcs.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_greatest.sql',
    path.join(__dirname, 'function_greatest.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_greatest_error.sql',
    path.join(__dirname, 'function_greatest_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('function_least.sql', path.join(__dirname, 'function_least.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_success_cases.sql',
    path.join(__dirname, 'function_success_cases.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_datetime_types.sql',
    path.join(__dirname, 'function_datetime_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'date_format_fraction.sql',
    path.join(__dirname, 'date_format_fraction.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_type_combinations.sql',
    path.join(__dirname, 'function_type_combinations.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_edge_cases.sql',
    path.join(__dirname, 'function_edge_cases.sql'),
    { verify_field_types: true }
  );
  runTests('function_abs.sql', path.join(__dirname, 'function_abs.sql'), {
    verify_field_types: true,
  });
  runTests('function_names.sql', path.join(__dirname, 'function_names.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_hex_round.sql',
    path.join(__dirname, 'function_hex_round.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_edge_cases_error.sql',
    path.join(__dirname, 'function_edge_cases_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_arithmetic_types.sql',
    path.join(__dirname, 'function_arithmetic_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_comparison_types.sql',
    path.join(__dirname, 'function_comparison_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_text_merge_types.sql',
    path.join(__dirname, 'function_text_merge_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_string_types.sql',
    path.join(__dirname, 'function_string_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_string_types_error.sql',
    path.join(__dirname, 'function_string_types_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_logical_types.sql',
    path.join(__dirname, 'function_logical_types.sql'),
    { verify_field_types: true }
  );
  runTests('function_user.sql', path.join(__dirname, 'function_user.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_last_insert_id.sql',
    path.join(__dirname, 'function_last_insert_id.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_session_info.sql',
    path.join(__dirname, 'function_session_info.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_row_count.sql',
    path.join(__dirname, 'function_row_count.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_benchmark.sql',
    path.join(__dirname, 'function_benchmark.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_name_const.sql',
    path.join(__dirname, 'function_name_const.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_name_const_error.sql',
    path.join(__dirname, 'function_name_const_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_charset.sql',
    path.join(__dirname, 'function_charset.sql'),
    { verify_field_types: true }
  );
  runTests('function_tier3.sql', path.join(__dirname, 'function_tier3.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_substring_index.sql',
    path.join(__dirname, 'function_substring_index.sql'),
    { verify_field_types: true }
  );
  runTests('function_utc.sql', path.join(__dirname, 'function_utc.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_clock_precision.sql',
    path.join(__dirname, 'function_clock_precision.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_days_seconds.sql',
    path.join(__dirname, 'function_days_seconds.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_time_sec.sql',
    path.join(__dirname, 'function_time_sec.sql'),
    { verify_field_types: true }
  );
  runTests('function_make.sql', path.join(__dirname, 'function_make.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_addtime.sql',
    path.join(__dirname, 'function_addtime.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_timediff.sql',
    path.join(__dirname, 'function_timediff.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_timestamp.sql',
    path.join(__dirname, 'function_timestamp.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_time_format.sql',
    path.join(__dirname, 'function_time_format.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_convert_tz.sql',
    path.join(__dirname, 'function_convert_tz.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_str_to_date.sql',
    path.join(__dirname, 'function_str_to_date.sql'),
    { verify_field_types: true }
  );
  runTests('function_period.sql', path.join(__dirname, 'function_period.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_regexp_like.sql',
    path.join(__dirname, 'function_regexp_like.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_regexp_like_error.sql',
    path.join(__dirname, 'function_regexp_like_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('operator_regexp.sql', path.join(__dirname, 'operator_regexp.sql'), {
    verify_field_types: true,
  });
  runTests(
    'operator_regexp_error.sql',
    path.join(__dirname, 'operator_regexp_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_regexp_instr.sql',
    path.join(__dirname, 'function_regexp_instr.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_regexp_instr_error.sql',
    path.join(__dirname, 'function_regexp_instr_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_regexp_substr.sql',
    path.join(__dirname, 'function_regexp_substr.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_regexp_substr_error.sql',
    path.join(__dirname, 'function_regexp_substr_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_regexp_replace.sql',
    path.join(__dirname, 'function_regexp_replace.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_regexp_replace_error.sql',
    path.join(__dirname, 'function_regexp_replace_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_period_error.sql',
    path.join(__dirname, 'function_period_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_bit_count.sql',
    path.join(__dirname, 'function_bit_count.sql'),
    { verify_field_types: true }
  );
  runTests('operator_div.sql', path.join(__dirname, 'operator_div.sql'), {
    verify_field_types: true,
  });
  runTests(
    'operator_div_error.sql',
    path.join(__dirname, 'operator_div_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'operator_bitwise.sql',
    path.join(__dirname, 'operator_bitwise.sql'),
    { verify_field_types: true }
  );
  runTests(
    'operator_bitwise_error.sql',
    path.join(__dirname, 'operator_bitwise_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests(
    'operator_logical_alias.sql',
    path.join(__dirname, 'operator_logical_alias.sql'),
    { verify_field_types: true }
  );
  runTests('operator_shift.sql', path.join(__dirname, 'operator_shift.sql'), {
    verify_field_types: true,
  });
  runTests('function_hash.sql', path.join(__dirname, 'function_hash.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_crc_conv.sql',
    path.join(__dirname, 'function_crc_conv.sql'),
    { verify_field_types: true }
  );
  runTests('function_uuid.sql', path.join(__dirname, 'function_uuid.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_json_array.sql',
    path.join(__dirname, 'function_json_array.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_array_error.sql',
    path.join(__dirname, 'function_json_array_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'json_number_type.sql',
    path.join(__dirname, 'json_number_type.sql'),
    { verify_field_types: true }
  );
  runTests(
    'json_collate_type.sql',
    path.join(__dirname, 'json_collate_type.sql'),
    { verify_field_types: true }
  );
  runTests(
    'concat_length_type.sql',
    path.join(__dirname, 'concat_length_type.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_extract.sql',
    path.join(__dirname, 'function_json_extract.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_extract_error.sql',
    path.join(__dirname, 'function_json_extract_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_length.sql',
    path.join(__dirname, 'function_json_length.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_length_error.sql',
    path.join(__dirname, 'function_json_length_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_valid.sql',
    path.join(__dirname, 'function_json_valid.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_valid_error.sql',
    path.join(__dirname, 'function_json_valid_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_schema_valid.sql',
    path.join(__dirname, 'function_json_schema_valid.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_schema_valid_error.sql',
    path.join(__dirname, 'function_json_schema_valid_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_schema_validation_report.sql',
    path.join(__dirname, 'function_json_schema_validation_report.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_schema_validation_report_error.sql',
    path.join(__dirname, 'function_json_schema_validation_report_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_depth.sql',
    path.join(__dirname, 'function_json_depth.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_depth_error.sql',
    path.join(__dirname, 'function_json_depth_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_keys.sql',
    path.join(__dirname, 'function_json_keys.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_keys_error.sql',
    path.join(__dirname, 'function_json_keys_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_quote.sql',
    path.join(__dirname, 'function_json_quote.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_quote_error.sql',
    path.join(__dirname, 'function_json_quote_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_type.sql',
    path.join(__dirname, 'function_json_type.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_type_error.sql',
    path.join(__dirname, 'function_json_type_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_unquote.sql',
    path.join(__dirname, 'function_json_unquote.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_unquote_error.sql',
    path.join(__dirname, 'function_json_unquote_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_object.sql',
    path.join(__dirname, 'function_json_object.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_object_error.sql',
    path.join(__dirname, 'function_json_object_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_contains_path.sql',
    path.join(__dirname, 'function_json_contains_path.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_contains_path_error.sql',
    path.join(__dirname, 'function_json_contains_path_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_remove.sql',
    path.join(__dirname, 'function_json_remove.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_remove_error.sql',
    path.join(__dirname, 'function_json_remove_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_array_insert.sql',
    path.join(__dirname, 'function_json_array_insert.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_array_insert_error.sql',
    path.join(__dirname, 'function_json_array_insert_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_set.sql',
    path.join(__dirname, 'function_json_set.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_set_error.sql',
    path.join(__dirname, 'function_json_set_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_insert.sql',
    path.join(__dirname, 'function_json_insert.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_insert_error.sql',
    path.join(__dirname, 'function_json_insert_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_replace.sql',
    path.join(__dirname, 'function_json_replace.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_replace_error.sql',
    path.join(__dirname, 'function_json_replace_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_merge_preserve.sql',
    path.join(__dirname, 'function_json_merge_preserve.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_merge_preserve_error.sql',
    path.join(__dirname, 'function_json_merge_preserve_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_merge.sql',
    path.join(__dirname, 'function_json_merge.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_merge_error.sql',
    path.join(__dirname, 'function_json_merge_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_merge_patch.sql',
    path.join(__dirname, 'function_json_merge_patch.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_merge_patch_error.sql',
    path.join(__dirname, 'function_json_merge_patch_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_contains.sql',
    path.join(__dirname, 'function_json_contains.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_contains_error.sql',
    path.join(__dirname, 'function_json_contains_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_member_of.sql',
    path.join(__dirname, 'function_json_member_of.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_member_of_error.sql',
    path.join(__dirname, 'function_json_member_of_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_overlaps.sql',
    path.join(__dirname, 'function_json_overlaps.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_overlaps_error.sql',
    path.join(__dirname, 'function_json_overlaps_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_pretty.sql',
    path.join(__dirname, 'function_json_pretty.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_pretty_error.sql',
    path.join(__dirname, 'function_json_pretty_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_search.sql',
    path.join(__dirname, 'function_json_search.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_search_error.sql',
    path.join(__dirname, 'function_json_search_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_value.sql',
    path.join(__dirname, 'function_json_value.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_value_error.sql',
    path.join(__dirname, 'function_json_value_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_storage_free.sql',
    path.join(__dirname, 'function_json_storage_free.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_storage_free_error.sql',
    path.join(__dirname, 'function_json_storage_free_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_json_storage_size.sql',
    path.join(__dirname, 'function_json_storage_size.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_storage_size_error.sql',
    path.join(__dirname, 'function_json_storage_size_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('function_inet.sql', path.join(__dirname, 'function_inet.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_find_in_set.sql',
    path.join(__dirname, 'function_find_in_set.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_extract.sql',
    path.join(__dirname, 'function_extract.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_is_uuid.sql',
    path.join(__dirname, 'function_is_uuid.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_uuid_bin.sql',
    path.join(__dirname, 'function_uuid_bin.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_uuid_bin_error.sql',
    path.join(__dirname, 'function_uuid_bin_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_uuid_short.sql',
    path.join(__dirname, 'function_uuid_short.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_random_bytes.sql',
    path.join(__dirname, 'function_random_bytes.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_random_bytes_error.sql',
    path.join(__dirname, 'function_random_bytes_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'function_compress.sql',
    path.join(__dirname, 'function_compress.sql'),
    { verify_field_types: true }
  );
  runTests('function_aes.sql', path.join(__dirname, 'function_aes.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_truncate_rand.sql',
    path.join(__dirname, 'function_truncate_rand.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_aggregate_stats.sql',
    path.join(__dirname, 'function_aggregate_stats.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_aggregate_bitwise.sql',
    path.join(__dirname, 'function_aggregate_bitwise.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_agg.sql',
    path.join(__dirname, 'function_json_agg.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_json_agg_error.sql',
    path.join(__dirname, 'function_json_agg_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'operator_control_flow.sql',
    path.join(__dirname, 'operator_control_flow.sql'),
    { verify_field_types: true }
  );
  runTests('collation.sql', path.join(__dirname, 'collation.sql'), {
    verify_field_types: true,
  });
  runTests(
    'collation_function.sql',
    path.join(__dirname, 'collation_function.sql'),
    { verify_field_types: true }
  );
  runTests(
    'coercibility_function.sql',
    path.join(__dirname, 'coercibility_function.sql'),
    { verify_field_types: true }
  );
  runTests('position.sql', path.join(__dirname, 'position.sql'), {
    verify_field_types: true,
  });
  runTests('collation_error.sql', path.join(__dirname, 'collation_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests(
    'collation_charset_mismatch_error.sql',
    path.join(__dirname, 'collation_charset_mismatch_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('case.sql', path.join(__dirname, 'case.sql'), {
    verify_field_types: true,
  });
  runTests(
    'exponent_literal_types.sql',
    path.join(__dirname, 'exponent_literal_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'null_and_text_arithmetic.sql',
    path.join(__dirname, 'null_and_text_arithmetic.sql'),
    { verify_field_types: true }
  );
  runTests(
    'decimal_multiply.sql',
    path.join(__dirname, 'decimal_multiply.sql'),
    { verify_field_types: true }
  );
  runTests('round_decimal.sql', path.join(__dirname, 'round_decimal.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_uuid_version.sql',
    path.join(__dirname, 'function_uuid_version.sql'),
    { verify_field_types: true }
  );
  runTests('function_conv.sql', path.join(__dirname, 'function_conv.sql'), {
    verify_field_types: true,
  });
  runTests('function_rand.sql', path.join(__dirname, 'function_rand.sql'), {
    verify_field_types: true,
  });
  runTests('function_char.sql', path.join(__dirname, 'function_char.sql'), {
    verify_field_types: true,
  });
  runTests('charset_bytes.sql', path.join(__dirname, 'charset_bytes.sql'), {
    verify_field_types: true,
  });
  runTests('function_elt.sql', path.join(__dirname, 'function_elt.sql'), {
    verify_field_types: true,
  });
  runTests('function_field.sql', path.join(__dirname, 'function_field.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_interval.sql',
    path.join(__dirname, 'function_interval.sql'),
    { verify_field_types: true }
  );
  runTests(
    'operator_sounds_like.sql',
    path.join(__dirname, 'operator_sounds_like.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_format_bytes.sql',
    path.join(__dirname, 'function_format_bytes.sql'),
    { verify_field_types: true }
  );
  runTests('function_insert.sql', path.join(__dirname, 'function_insert.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_make_set_export_set.sql',
    path.join(__dirname, 'function_make_set_export_set.sql'),
    { verify_field_types: true }
  );
  runTests('function_format.sql', path.join(__dirname, 'function_format.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_md5_sha1.sql',
    path.join(__dirname, 'function_md5_sha1.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_statement_digest_text.sql',
    path.join(__dirname, 'function_statement_digest_text.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_statement_digest_text_error.sql',
    path.join(__dirname, 'function_statement_digest_text_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests('function_sha2.sql', path.join(__dirname, 'function_sha2.sql'), {
    verify_field_types: true,
  });
  runTests('function_base64.sql', path.join(__dirname, 'function_base64.sql'), {
    verify_field_types: true,
  });
  runTests('function_quote.sql', path.join(__dirname, 'function_quote.sql'), {
    verify_field_types: true,
  });
  runTests(
    'function_soundex.sql',
    path.join(__dirname, 'function_soundex.sql'),
    { verify_field_types: true }
  );
  runTests(
    'function_inet_ntoa.sql',
    path.join(__dirname, 'function_inet_ntoa.sql'),
    { verify_field_types: true }
  );
  runTests('is_operators.sql', path.join(__dirname, 'is_operators.sql'), {
    verify_field_types: true,
  });
  runTests('aggregate_extra.sql', path.join(__dirname, 'aggregate_extra.sql'), {
    verify_field_types: true,
  });
  runTests(
    'aggregate_extra_error.sql',
    path.join(__dirname, 'aggregate_extra_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('aggregate_basic.sql', path.join(__dirname, 'aggregate_basic.sql'), {
    verify_field_types: true,
  });
  runTests('binary_operator.sql', path.join(__dirname, 'binary_operator.sql'), {
    verify_field_types: true,
  });
  runTests('cast_targets.sql', path.join(__dirname, 'cast_targets.sql'), {
    verify_field_types: true,
  });
  runTests(
    'comparison_compile_types.sql',
    path.join(__dirname, 'comparison_compile_types.sql'),
    { verify_field_types: true }
  );
  runTests('between.sql', path.join(__dirname, 'between.sql'), {
    verify_field_types: true,
  });
  runTests('leaf_values.sql', path.join(__dirname, 'leaf_values.sql'), {
    verify_field_types: true,
  });
  runTests(
    'collation_temporal_misc.sql',
    path.join(__dirname, 'collation_temporal_misc.sql'),
    { verify_field_types: true }
  );
  runTests(
    'collation_strings.sql',
    path.join(__dirname, 'collation_strings.sql'),
    { verify_field_types: true }
  );
  runTests(
    'collation_general_ci.sql',
    path.join(__dirname, 'collation_general_ci.sql'),
    { verify_field_types: true }
  );
  runTests(
    'collation_charset_mix.sql',
    path.join(__dirname, 'collation_charset_mix.sql'),
    { verify_field_types: true }
  );
});

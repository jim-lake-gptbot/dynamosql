const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Temp', function () {
  runTests(
    'memory_affected_rows_variants.sql',
    path.join(__dirname, 'memory_affected_rows_variants.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_affected_rows.sql',
    path.join(__dirname, 'memory_affected_rows.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_multi_table_keyless.sql',
    path.join(__dirname, 'memory_multi_table_keyless.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_multi_table_composite_pk.sql',
    path.join(__dirname, 'memory_multi_table_composite_pk.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_locking_read.sql',
    path.join(__dirname, 'memory_locking_read.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('temp.sql', path.join(__dirname, 'temp.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('temp_error.sql', path.join(__dirname, 'temp_error.sql'), {
    allowedErrors: 'SAME_CODE',

    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_edge_cases.sql',
    path.join(__dirname, 'memory_edge_cases.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_comment.sql',
    path.join(__dirname, 'memory_default_comment.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_table_comment.sql',
    path.join(__dirname, 'memory_table_comment.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_insert_default.sql',
    path.join(__dirname, 'memory_insert_default.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_insert_default_error.sql',
    path.join(__dirname, 'memory_insert_default_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_insert_column_ref.sql',
    path.join(__dirname, 'memory_insert_column_ref.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_insert_column_ref_error.sql',
    path.join(__dirname, 'memory_insert_column_ref_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_write_paths.sql',
    path.join(__dirname, 'memory_write_paths.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_expr.sql',
    path.join(__dirname, 'memory_default_expr.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_timestamp.sql',
    path.join(__dirname, 'memory_default_timestamp.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_on_update.sql',
    path.join(__dirname, 'memory_on_update.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_show.sql',
    path.join(__dirname, 'memory_default_show.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_ctas.sql',
    path.join(__dirname, 'memory_default_ctas.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_default_expr_error.sql',
    path.join(__dirname, 'memory_default_expr_error.sql'),
    { checkChanged: true, allowedErrors: 'SAME_CODE' }
  );
  runTests('memory_optimize.sql', path.join(__dirname, 'memory_optimize.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_optimize_error.sql',
    path.join(__dirname, 'memory_optimize_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true }
  );
  runTests(
    'memory_field_types.sql',
    path.join(__dirname, 'memory_field_types.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_truthiness.sql',
    path.join(__dirname, 'memory_truthiness.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_text_json_types.sql',
    path.join(__dirname, 'memory_text_json_types.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_json.sql', path.join(__dirname, 'memory_json.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_json_error.sql',
    path.join(__dirname, 'memory_json_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_scalar.sql',
    path.join(__dirname, 'memory_json_scalar.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_scalar_error.sql',
    path.join(__dirname, 'memory_json_scalar_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_mutate.sql',
    path.join(__dirname, 'memory_json_mutate.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_compare.sql',
    path.join(__dirname, 'memory_json_compare.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_group_join.sql',
    path.join(__dirname, 'memory_json_group_join.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_ordering.sql',
    path.join(__dirname, 'memory_json_ordering.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_numeric.sql',
    path.join(__dirname, 'memory_json_numeric.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_returning.sql',
    path.join(__dirname, 'memory_json_returning.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_functions.sql',
    path.join(__dirname, 'memory_json_functions.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_arrow.sql',
    path.join(__dirname, 'memory_json_arrow.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_arrow_error.sql',
    path.join(__dirname, 'memory_json_arrow_error.sql'),
    {
      allowedErrors: 'SAME_CODE',

      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'memory_json_scalar_string.sql',
    path.join(__dirname, 'memory_json_scalar_string.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_json_scalar_sql.sql',
    path.join(__dirname, 'memory_json_scalar_sql.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('collation.sql', path.join(__dirname, 'collation.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_json_collation.sql',
    path.join(__dirname, 'memory_json_collation.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_utf8mb3.sql', path.join(__dirname, 'memory_utf8mb3.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_json_collation_error.sql',
    path.join(__dirname, 'memory_json_collation_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'memory_collation_function.sql',
    path.join(__dirname, 'memory_collation_function.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_ctas.sql', path.join(__dirname, 'memory_ctas.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_ctas_error.sql',
    path.join(__dirname, 'memory_ctas_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('temp_keyless.sql', path.join(__dirname, 'temp_keyless.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'temp_keyless_error.sql',
    path.join(__dirname, 'temp_keyless_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_intstr.sql', path.join(__dirname, 'memory_intstr.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_key_normalize.sql',
    path.join(__dirname, 'memory_key_normalize.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_key_normalize_error.sql',
    path.join(__dirname, 'memory_key_normalize_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_unique.sql', path.join(__dirname, 'memory_unique.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_unique_error.sql',
    path.join(__dirname, 'memory_unique_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_unique_key.sql',
    path.join(__dirname, 'memory_unique_key.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_unique_key_error.sql',
    path.join(__dirname, 'memory_unique_key_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_btree_index.sql',
    path.join(__dirname, 'memory_btree_index.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_btree_index_error.sql',
    path.join(__dirname, 'memory_btree_index_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_btree_order.sql',
    path.join(__dirname, 'memory_btree_order.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_index_kinds.sql',
    path.join(__dirname, 'memory_index_kinds.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_index_kinds_error.sql',
    path.join(__dirname, 'memory_index_kinds_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_index_probe.sql',
    path.join(__dirname, 'memory_index_probe.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_null_key.sql', path.join(__dirname, 'memory_null_key.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_null_key_error.sql',
    path.join(__dirname, 'memory_null_key_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_null_key_wide.sql',
    path.join(__dirname, 'memory_null_key_wide.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_null_key_wide_error.sql',
    path.join(__dirname, 'memory_null_key_wide_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_ai_ci_key.sql',
    path.join(__dirname, 'memory_ai_ci_key.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_ai_ci_key_error.sql',
    path.join(__dirname, 'memory_ai_ci_key_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_strict.sql', path.join(__dirname, 'memory_strict.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_strict_error.sql',
    path.join(__dirname, 'memory_strict_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_null_matrix_error.sql',
    path.join(__dirname, 'memory_null_matrix_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_misuse_error.sql',
    path.join(__dirname, 'memory_misuse_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_union.sql', path.join(__dirname, 'memory_union.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_union_error.sql',
    path.join(__dirname, 'memory_union_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_convert_decimal.sql',
    path.join(__dirname, 'memory_convert_decimal.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_decimal_sum.sql',
    path.join(__dirname, 'memory_decimal_sum.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_decimal_small_mul.sql',
    path.join(__dirname, 'memory_decimal_small_mul.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_decimal_wide.sql',
    path.join(__dirname, 'memory_decimal_wide.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_decimal_wide_error.sql',
    path.join(__dirname, 'memory_decimal_wide_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_convert_double.sql',
    path.join(__dirname, 'memory_convert_double.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  for (const name of [
    'memory_convert_int.sql',
    'memory_convert_int_nonstrict.sql',
    'memory_convert_string.sql',
    'memory_convert_update.sql',
    'memory_convert_dup.sql',
    'memory_convert_string_nonstrict.sql',
    'memory_convert_ignore.sql',
    'memory_convert_nonstrict_range.sql',
    'memory_convert_precision.sql',
    'memory_convert_trim.sql',
    'memory_convert_numeric_literal.sql',
    'memory_insert_implicit_default.sql',
    'time_insert_range.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_convert_int_error.sql',
    'memory_convert_int_nonstrict_error.sql',
    'memory_convert_decimal_error.sql',
    'memory_convert_double_error.sql',
    'memory_convert_string_error.sql',
    'memory_convert_string_nonstrict_error.sql',
    'memory_convert_ignore_error.sql',
    'memory_convert_precision_error.sql',
    'memory_convert_empty_error.sql',
    'memory_convert_char_error.sql',
    'memory_convert_date_error.sql',
    'time_insert_range_error.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      allowedErrors: 'SAME_CODE',

      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_pad_compare.sql',
    'memory_pad_insert.sql',
    'memory_pad_update.sql',
    'memory_pad_collation.sql',
    'memory_pad_unique.sql',
    'memory_pad_column_collate.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_pad_insert_error.sql',
    'memory_pad_update_error.sql',
    'memory_pad_unique_error.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      allowedErrors: 'SAME_CODE',

      checkChanged: true,
      verify_field_types: true,
    });
  }
  runTests(
    'memory_update_case.sql',
    path.join(__dirname, 'memory_update_case.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_store_convert.sql',
    path.join(__dirname, 'memory_store_convert.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_store_convert_nonstrict.sql',
    path.join(__dirname, 'memory_store_convert_nonstrict.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_store_convert_error.sql',
    path.join(__dirname, 'memory_store_convert_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_zero_date_chain.sql',
    path.join(__dirname, 'memory_zero_date_chain.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_zero_date_chain_error.sql',
    path.join(__dirname, 'memory_zero_date_chain_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_enum.sql', path.join(__dirname, 'memory_enum.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_enum_error.sql',
    path.join(__dirname, 'memory_enum_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_set.sql', path.join(__dirname, 'memory_set.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_set_error.sql',
    path.join(__dirname, 'memory_set_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_enum_key.sql', path.join(__dirname, 'memory_enum_key.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_enum_key_error.sql',
    path.join(__dirname, 'memory_enum_key_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_set_key.sql', path.join(__dirname, 'memory_set_key.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_set_key_error.sql',
    path.join(__dirname, 'memory_set_key_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_alias.sql', path.join(__dirname, 'memory_alias.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_create_valid.sql',
    path.join(__dirname, 'memory_create_valid.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_create_validation_error.sql',
    path.join(__dirname, 'memory_create_validation_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests('memory_bit.sql', path.join(__dirname, 'memory_bit.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_unsigned_order.sql',
    path.join(__dirname, 'memory_unsigned_order.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_bool_int.sql', path.join(__dirname, 'memory_bool_int.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_bit_error.sql',
    path.join(__dirname, 'memory_bit_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_columns_types.sql',
    path.join(__dirname, 'memory_columns_types.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_show_types.sql',
    path.join(__dirname, 'memory_show_types.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('memory_lob_json.sql', path.join(__dirname, 'memory_lob_json.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'memory_auto_increment.sql',
    path.join(__dirname, 'memory_auto_increment.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_auto_increment_error.sql',
    path.join(__dirname, 'memory_auto_increment_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_alter_column.sql',
    path.join(__dirname, 'memory_alter_column.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'memory_alter_column_error.sql',
    path.join(__dirname, 'memory_alter_column_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  for (const name of [
    'memory_alter_add.sql',
    'memory_alter_index.sql',
    'memory_alter_table_opts.sql',
    'memory_alter_modify.sql',
    'memory_alter_default.sql',
    'memory_alter_multi.sql',
    'memory_rename_table.sql',
    'memory_alter_pk.sql',
    'memory_alter_drop.sql',
    'memory_alter_change.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_alter_table_opts_error.sql',
    'memory_alter_index_error.sql',
    'memory_alter_index_dupes_error.sql',
    'memory_alter_default_error.sql',
    'memory_alter_default_nullable_error.sql',
    'memory_alter_drop_error.sql',
    'memory_alter_pk_error.sql',
    'memory_alter_add_error.sql',
    'memory_alter_multi_error.sql',
    'memory_alter_modify_error.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      allowedErrors: 'SAME_CODE',
      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_tx_implicit_commit.sql',
    'memory_tx_implicit_commit_noop.sql',
    'memory_tx_implicit_commit_temp.sql',
    'memory_tx_readonly_mode.sql',
    'memory_tx_readonly_ddl.sql',
    'memory_tx_readonly.sql',
    'memory_tx_autocommit.sql',
    'memory_tx_autocommit_open.sql',
    'memory_tx_autocommit_set.sql',
    'memory_tx_autocommit_show.sql',
    'memory_tx_autocommit_bare.sql',
    'memory_tx_autocommit_toggle.sql',
    'memory_multi_table_atomic.sql',
    'memory_ctas_tx_rollback.sql',
    'memory_ctas_read_own_tx.sql',
    'memory_tx_ddl_boundary.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      checkChanged: true,
      verify_field_types: true,
    });
  }
  for (const name of [
    'memory_tx_implicit_commit_error.sql',
    'memory_tx_autocommit_error.sql',
    'memory_tx_autocommit_reject_error.sql',
    'memory_tx_readonly_error.sql',
    'memory_tx_autocommit_toggle_error.sql',
    'memory_tx_stmt_atomic_error.sql',
    'memory_multi_table_atomic_error.sql',
    'memory_ctas_autocommit0_error.sql',
    'memory_ctas_tx_error.sql',
    'memory_ctas_failed_error.sql',
  ]) {
    runTests(name, path.join(__dirname, name), {
      allowedErrors: 'SAME_CODE',
      checkChanged: true,
      verify_field_types: true,
    });
  }
});

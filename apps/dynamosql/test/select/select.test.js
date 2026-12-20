const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Select', function () {
  runTests('select.sql', path.join(__dirname, 'select.sql'), {
    verify_field_types: true,
  });
  runTests('from_dual.sql', path.join(__dirname, 'from_dual.sql'), {
    allowedErrors: 'NONE',
  });
  runTests('in_subquery.sql', path.join(__dirname, 'in_subquery.sql'), {
    verify_field_types: true,
  });
  runTests(
    'in_subquery_error.sql',
    path.join(__dirname, 'in_subquery_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests('sort.sql', path.join(__dirname, 'sort.sql'), {
    verify_field_types: true,
  });
  runTests('sort_error.sql', path.join(__dirname, 'sort_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests(
    'order_by_expr_types.sql',
    path.join(__dirname, 'order_by_expr_types.sql'),
    { verify_field_types: true }
  );
  runTests('distinct.sql', path.join(__dirname, 'distinct.sql'), {
    verify_field_types: true,
  });
  runTests('union.sql', path.join(__dirname, 'union.sql'), {
    verify_field_types: true,
  });
  runTests('union_error.sql', path.join(__dirname, 'union_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('union_raw.sql', path.join(__dirname, 'union_raw.sql'), {
    verify_field_types: true,
  });
  runTests(
    'distinct_function_types.sql',
    path.join(__dirname, 'distinct_function_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'distinct_function_json_types.sql',
    path.join(__dirname, 'distinct_function_json_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'distinct_function_json_coalesce.sql',
    path.join(__dirname, 'distinct_function_json_coalesce.sql'),
    { verify_field_types: true }
  );
  runTests(
    'distinct_computed_text_blob.sql',
    path.join(__dirname, 'distinct_computed_text_blob.sql'),
    { verify_field_types: true }
  );
  runTests('group.sql', path.join(__dirname, 'group.sql'), {
    verify_field_types: true,
  });
  runTests('group_alias.sql', path.join(__dirname, 'group_alias.sql'), {
    verify_field_types: true,
  });
  runTests(
    'group_alias_error.sql',
    path.join(__dirname, 'group_alias_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests('limit.sql', path.join(__dirname, 'limit.sql'), {
    verify_field_types: true,
  });
  runTests('where.sql', path.join(__dirname, 'where.sql'), {
    verify_field_types: true,
  });
  runTests(
    'where_truthiness.sql',
    path.join(__dirname, 'where_truthiness.sql'),
    { verify_field_types: true }
  );
  runTests(
    'where_constant_truth.sql',
    path.join(__dirname, 'where_constant_truth.sql'),
    { verify_field_types: true }
  );
  runTests('alias.sql', path.join(__dirname, 'alias.sql'), {
    verify_field_types: true,
  });
  runTests(
    'select_star_mixed.sql',
    path.join(__dirname, 'select_star_mixed.sql'),
    { verify_field_types: true }
  );
  runTests('qualified_star.sql', path.join(__dirname, 'qualified_star.sql'), {
    verify_field_types: true,
  });
  runTests(
    'qualified_star_error.sql',
    path.join(__dirname, 'qualified_star_error.sql'),
    { allowedErrors: 'SAME_CODE' }
  );
  runTests(
    'group_edge_cases.sql',
    path.join(__dirname, 'group_edge_cases.sql'),
    { verify_field_types: true }
  );
  runTests('having.sql', path.join(__dirname, 'having.sql'), {
    verify_field_types: true,
  });
  runTests('having_error.sql', path.join(__dirname, 'having_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('subquery.sql', path.join(__dirname, 'subquery.sql'), {
    verify_field_types: true,
  });
  runTests('subquery_error.sql', path.join(__dirname, 'subquery_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests(
    'select_list_subquery.sql',
    path.join(__dirname, 'select_list_subquery.sql'),
    { verify_field_types: true }
  );
  runTests(
    'select_list_subquery_error.sql',
    path.join(__dirname, 'select_list_subquery_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('derived_table.sql', path.join(__dirname, 'derived_table.sql'), {
    verify_field_types: true,
  });
  runTests(
    'derived_table_alias_list.sql',
    path.join(__dirname, 'derived_table_alias_list.sql'),
    { verify_field_types: true }
  );
  runTests(
    'derived_table_alias_list_error.sql',
    path.join(__dirname, 'derived_table_alias_list_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'derived_table_types.sql',
    path.join(__dirname, 'derived_table_types.sql'),
    { verify_field_types: true }
  );
  runTests(
    'derived_null_fields.sql',
    path.join(__dirname, 'derived_null_fields.sql'),
    { verify_field_types: true, verify_field_widths: true }
  );
  runTests('cast_fields.sql', path.join(__dirname, 'cast_fields.sql'), {
    verify_field_types: true,
    verify_field_widths: true,
  });
  runTests('div_fields.sql', path.join(__dirname, 'div_fields.sql'), {
    verify_field_types: true,
    verify_field_widths: true,
  });
  runTests(
    'derived_table_stream.sql',
    path.join(__dirname, 'derived_table_stream.sql'),
    { verify_field_types: true }
  );
  runTests(
    'derived_table_order_limit.sql',
    path.join(__dirname, 'derived_table_order_limit.sql'),
    { verify_field_types: true }
  );
  runTests('derived_time.sql', path.join(__dirname, 'derived_time.sql'), {
    verify_field_types: true,
  });
  runTests('json_table.sql', path.join(__dirname, 'json_table.sql'), {
    verify_field_types: true,
  });
  runTests(
    'json_table_error.sql',
    path.join(__dirname, 'json_table_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'derived_table_error.sql',
    path.join(__dirname, 'derived_table_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true },
    path.join(__dirname, 'advanced.sql')
  );
  runTests('advanced_error.sql', path.join(__dirname, 'advanced_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('aggregate.sql', path.join(__dirname, 'aggregate.sql'), {
    verify_field_types: true,
  });
  runTests('window.sql', path.join(__dirname, 'window.sql'), {
    verify_field_types: true,
  });
  runTests('window_rank_lag.sql', path.join(__dirname, 'window_rank_lag.sql'), {
    verify_field_types: true,
  });
  runTests('window_rank.sql', path.join(__dirname, 'window_rank.sql'), {
    verify_field_types: true,
  });
  runTests('window_lead.sql', path.join(__dirname, 'window_lead.sql'), {
    verify_field_types: true,
  });
  runTests('window_value.sql', path.join(__dirname, 'window_value.sql'), {
    verify_field_types: true,
  });
  runTests(
    'window_aggregates.sql',
    path.join(__dirname, 'window_aggregates.sql'),
    { verify_field_types: true }
  );
  runTests(
    'window_lag_lead_types.sql',
    path.join(__dirname, 'window_lag_lead_types.sql'),
    { verify_field_types: true }
  );
  runTests('window_error.sql', path.join(__dirname, 'window_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('window_named.sql', path.join(__dirname, 'window_named.sql'), {
    verify_field_types: true,
  });
  runTests(
    'window_named_error.sql',
    path.join(__dirname, 'window_named_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests('cast.sql', path.join(__dirname, 'cast.sql'), {
    verify_field_types: true,
  });
  runTests('functions.sql', path.join(__dirname, 'functions.sql'), {
    verify_field_types: true,
  });
  runTests('null_handling.sql', path.join(__dirname, 'null_handling.sql'), {
    verify_field_types: true,
  });
  runTests('operators.sql', path.join(__dirname, 'operators.sql'), {
    verify_field_types: true,
  });
  runTests('string_funcs.sql', path.join(__dirname, 'string_funcs.sql'), {
    verify_field_types: true,
  });
  runTests('collation_raw.sql', path.join(__dirname, 'collation_raw.sql'), {
    verify_field_types: true,
  });
  runTests('pad_select_raw.sql', path.join(__dirname, 'pad_select_raw.sql'), {
    verify_field_types: true,
  });
  runTests('syntax.sql', path.join(__dirname, 'syntax.sql'), {
    verify_field_types: true,
  });
});

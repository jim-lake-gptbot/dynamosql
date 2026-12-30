const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Insert', function () {
  runTests('insert.sql', path.join(__dirname, 'insert.sql'), {
    verify_field_types: true,
  });
  runTests('insert_error.sql', path.join(__dirname, 'insert_error.sql'), {
    allowedErrors: 'SAME_CODE',
    verify_field_types: true,
  });
  runTests('insert_select.sql', path.join(__dirname, 'insert_select.sql'), {
    verify_field_types: true,
  });
  runTests(
    'insert_select_error.sql',
    path.join(__dirname, 'insert_select_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'insert_numeric_key_error.sql',
    path.join(__dirname, 'insert_numeric_key_error.sql'),
    { allowedErrors: 'SAME_CODE', timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'insert_numeric_key_ignore.sql',
    path.join(__dirname, 'insert_numeric_key_ignore.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'insert_scalar_subquery.sql',
    path.join(__dirname, 'insert_scalar_subquery.sql'),
    { verify_field_types: true }
  );
  runTests(
    'insert_scalar_subquery_error.sql',
    path.join(__dirname, 'insert_scalar_subquery_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'insert_async_cells.sql',
    path.join(__dirname, 'insert_async_cells.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'insert_subquery_pred.sql',
    path.join(__dirname, 'insert_subquery_pred.sql'),
    { verify_field_types: true }
  );
  runTests('edge_cases.sql', path.join(__dirname, 'edge_cases.sql'), {
    verify_field_types: true,
  });
  runTests(
    'edge_cases_error.sql',
    path.join(__dirname, 'edge_cases_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'on_duplicate_key.sql',
    path.join(__dirname, 'on_duplicate_key.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'on_duplicate_key_error.sql',
    path.join(__dirname, 'on_duplicate_key_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'on_duplicate_key_raw.sql',
    path.join(__dirname, 'on_duplicate_key_raw.sql'),
    { checkChanged: true, skipAffected: true, verify_field_types: true }
  );
  runTests(
    'on_duplicate_alias.sql',
    path.join(__dirname, 'on_duplicate_alias.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'on_duplicate_alias_error.sql',
    path.join(__dirname, 'on_duplicate_alias_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests('no_column_list.sql', path.join(__dirname, 'no_column_list.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'no_column_list_error.sql',
    path.join(__dirname, 'no_column_list_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'division_by_zero_error.sql',
    path.join(__dirname, 'division_by_zero_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'division_by_zero_ignore.sql',
    path.join(__dirname, 'division_by_zero_ignore.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'division_by_zero_raw.sql',
    path.join(__dirname, 'division_by_zero_raw.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'strict_truncation_error.sql',
    path.join(__dirname, 'strict_truncation_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'strict_truncation.sql',
    path.join(__dirname, 'strict_truncation.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests('syntax.sql', path.join(__dirname, 'syntax.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('pad_insert_raw.sql', path.join(__dirname, 'pad_insert_raw.sql'), {
    checkChanged: true,
    skipAffected: true,
    verify_field_types: true,
  });
  runTests(
    'raw_json_encoding.sql',
    path.join(__dirname, 'raw_json_encoding.sql'),
    { checkChanged: true, skipAffected: true, verify_field_types: true }
  );
  runTests(
    'default_insert_raw.sql',
    path.join(__dirname, 'default_insert_raw.sql'),
    { checkChanged: true, verify_field_types: true },
    true
  );
});

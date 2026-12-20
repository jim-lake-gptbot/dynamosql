const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Update', function () {
  runTests('update.sql', path.join(__dirname, 'update.sql'), {
    verify_field_types: true,
  });
  runTests('multi_table.sql', path.join(__dirname, 'multi_table.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('edge_cases.sql', path.join(__dirname, 'edge_cases.sql'), {
    verify_field_types: true,
  });
  runTests('update_ignore.sql', path.join(__dirname, 'update_ignore.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('order_limit.sql', path.join(__dirname, 'order_limit.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'multi_table_comma.sql',
    path.join(__dirname, 'multi_table_comma.sql'),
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
    'division_by_zero_ignore.sql',
    path.join(__dirname, 'division_by_zero_ignore.sql'),
    { checkChanged: true, verify_field_types: true }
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
  runTests('pad_update_raw.sql', path.join(__dirname, 'pad_update_raw.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('update_default.sql', path.join(__dirname, 'update_default.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'update_scalar_subquery.sql',
    path.join(__dirname, 'update_scalar_subquery.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'update_scalar_subquery_error.sql',
    path.join(__dirname, 'update_scalar_subquery_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'update_default_error.sql',
    path.join(__dirname, 'update_default_error.sql'),
    {
      allowedErrors: 'SAME_CODE',
      skipAffected: true,
      checkChanged: true,
      verify_field_types: true,
    }
  );
  runTests(
    'update_native_raw.sql',
    path.join(__dirname, 'update_native_raw.sql'),
    { verify_field_types: true }
  );
  runTests(
    'update_native_raw_error.sql',
    path.join(__dirname, 'update_native_raw_error.sql'),
    { allowedErrors: 'SAME_CODE', skipAffected: true, verify_field_types: true }
  );
});

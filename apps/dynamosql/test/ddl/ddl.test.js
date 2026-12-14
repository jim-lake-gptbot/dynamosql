const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('DDL', function () {
  runTests('transactions.sql', path.join(__dirname, 'transactions.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });

  runTests(
    'create.sql',
    path.join(__dirname, 'create.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );

  runTests(
    'alter.sql',
    path.join(__dirname, 'alter.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'create_variations_error.sql',
    path.join(__dirname, 'create_variations_error.sql'),
    { allowedErrors: 'SAME_CODE', timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'drop.sql',
    path.join(__dirname, 'drop.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests('show.sql', path.join(__dirname, 'show.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_columns.sql', path.join(__dirname, 'show_columns.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('desc_columns.sql', path.join(__dirname, 'desc_columns.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_index.sql', path.join(__dirname, 'show_index.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_create.sql', path.join(__dirname, 'show_create.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests(
    'show_create_database.sql',
    path.join(__dirname, 'show_create_database.sql'),
    { timeout: 30000, verify_field_types: true }
  );
  runTests('show_warnings.sql', path.join(__dirname, 'show_warnings.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_like.sql', path.join(__dirname, 'show_like.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests(
    'show_character_set.sql',
    path.join(__dirname, 'show_character_set.sql'),
    { timeout: 30000, verify_field_types: true }
  );
  runTests('show_collation.sql', path.join(__dirname, 'show_collation.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('create_schema.sql', path.join(__dirname, 'create_schema.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_full.sql', path.join(__dirname, 'show_full.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_where.sql', path.join(__dirname, 'show_where.sql'), {
    timeout: 30000,
    verify_field_types: true,
  });
  runTests('show_error.sql', path.join(__dirname, 'show_error.sql'), {
    allowedErrors: 'SAME_CODE',
    timeout: 30000,
    verify_field_types: true,
  });
  runTests(
    'error_cases.sql',
    path.join(__dirname, 'error_cases.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'error_cases_error.sql',
    path.join(__dirname, 'error_cases_error.sql'),
    { allowedErrors: 'SAME_CODE', timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'ctas_numeric_key_error.sql',
    path.join(__dirname, 'ctas_numeric_key_error.sql'),
    { allowedErrors: 'SAME_CODE', timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'ctas_numeric_key_ignore.sql',
    path.join(__dirname, 'ctas_numeric_key_ignore.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'create_temporary.sql',
    path.join(__dirname, 'create_temporary.sql'),
    { verify_field_types: true }
  );
  runTests('create_types.sql', path.join(__dirname, 'create_types.sql'), {
    verify_field_types: true,
  });
  runTests('drop_multi.sql', path.join(__dirname, 'drop_multi.sql'), {
    verify_field_types: true,
  });
  runTests('drop_temporary.sql', path.join(__dirname, 'drop_temporary.sql'), {
    verify_field_types: true,
  });
  runTests(
    'drop_temporary_error.sql',
    path.join(__dirname, 'drop_temporary_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'drop_database_if_exists.sql',
    path.join(__dirname, 'drop_database_if_exists.sql'),
    { verify_field_types: true }
  );
  runTests(
    'drop_database_error.sql',
    path.join(__dirname, 'drop_database_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'transaction_modes.sql',
    path.join(__dirname, 'transaction_modes.sql'),
    { verify_field_types: true }
  );
});

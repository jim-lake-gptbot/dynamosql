const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Expression globals', function () {
  runTests('variables.sql', path.join(__dirname, 'variables.sql'), {
    verify_field_types: true,
  });
  runTests(
    'lock_wait_timeout.sql',
    path.join(__dirname, 'lock_wait_timeout.sql'),
    { verify_field_types: true }
  );
  runTests(
    'lock_wait_timeout_error.sql',
    path.join(__dirname, 'lock_wait_timeout_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

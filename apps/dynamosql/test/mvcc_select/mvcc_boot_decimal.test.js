const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot decimal', function () {
  runTests(
    'mvcc_boot_decimal.sql',
    path.join(__dirname, 'mvcc_boot_decimal.sql'),
    { checkChanged: true, verify_field_types: true }
  );
  runTests(
    'mvcc_boot_decimal_error.sql',
    path.join(__dirname, 'mvcc_boot_decimal_error.sql'),
    { allowedErrors: 'SAME_CODE', checkChanged: true, verify_field_types: true }
  );
  runTests(
    'mvcc_boot_decimal_wide.sql',
    path.join(__dirname, 'mvcc_boot_decimal_wide.sql'),
    { checkChanged: true, verify_field_types: true }
  );
});

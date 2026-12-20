const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot insert duplicate handling', function () {
  runTests(
    'mvcc_boot_insert_ignore.sql',
    path.join(__dirname, 'mvcc_boot_insert_ignore.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_duplicate_update.sql',
    path.join(__dirname, 'mvcc_boot_duplicate_update.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_duplicate_update_error.sql',
    path.join(__dirname, 'mvcc_boot_duplicate_update_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
  runTests(
    'mvcc_boot_replace.sql',
    path.join(__dirname, 'mvcc_boot_replace.sql'),
    { verify_field_types: true }
  );
});

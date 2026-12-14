const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot multi insert', function () {
  runTests(
    'mvcc_boot_multi_insert.sql',
    path.join(__dirname, 'mvcc_boot_multi_insert.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_multi_insert_error.sql',
    path.join(__dirname, 'mvcc_boot_multi_insert_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

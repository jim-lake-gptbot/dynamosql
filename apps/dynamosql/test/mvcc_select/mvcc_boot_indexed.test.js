const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot indexed', function () {
  runTests(
    'mvcc_boot_indexed.sql',
    path.join(__dirname, 'mvcc_boot_indexed.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_indexed_error.sql',
    path.join(__dirname, 'mvcc_boot_indexed_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot hash', function () {
  runTests('mvcc_boot_hash.sql', path.join(__dirname, 'mvcc_boot_hash.sql'), {
    verify_field_types: true,
  });
  runTests(
    'mvcc_boot_hash_error.sql',
    path.join(__dirname, 'mvcc_boot_hash_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

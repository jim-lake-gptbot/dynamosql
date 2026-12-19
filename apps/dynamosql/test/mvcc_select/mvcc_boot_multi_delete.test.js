const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot multi delete', function () {
  runTests(
    'mvcc_boot_multi_delete.sql',
    path.join(__dirname, 'mvcc_boot_multi_delete.sql'),
    { verify_field_types: true }
  );
});

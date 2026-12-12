const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot select', function () {
  runTests(
    'mvcc_boot_select.sql',
    path.join(__dirname, 'mvcc_boot_select.sql'),
    { verify_field_types: true }
  );
});

const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot multi update', function () {
  runTests(
    'mvcc_boot_multi_update.sql',
    path.join(__dirname, 'mvcc_boot_multi_update.sql'),
    { checkChanged: true, verify_field_types: true }
  );
});

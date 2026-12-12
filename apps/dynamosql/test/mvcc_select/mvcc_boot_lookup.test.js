const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot lookup', function () {
  runTests(
    'mvcc_boot_lookup.sql',
    path.join(__dirname, 'mvcc_boot_lookup.sql'),
    { verify_field_types: true }
  );
});

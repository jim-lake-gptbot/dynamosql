const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot dynamic defaults', function () {
  runTests(
    'mvcc_boot_dyn_defaults.sql',
    path.join(__dirname, 'mvcc_boot_dyn_defaults.sql'),
    { verify_field_types: true }
  );
});

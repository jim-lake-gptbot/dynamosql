const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot many', function () {
  runTests('mvcc_boot_many.sql', path.join(__dirname, 'mvcc_boot_many.sql'), {
    verify_field_types: true,
  });
});

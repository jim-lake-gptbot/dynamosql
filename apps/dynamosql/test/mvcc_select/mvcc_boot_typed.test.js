const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot typed', function () {
  runTests('mvcc_boot_typed.sql', path.join(__dirname, 'mvcc_boot_typed.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
});

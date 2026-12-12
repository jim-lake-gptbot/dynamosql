const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot list', function () {
  runTests('mvcc_boot_list.sql', path.join(__dirname, 'mvcc_boot_list.sql'), {
    verify_field_types: true,
  });
});

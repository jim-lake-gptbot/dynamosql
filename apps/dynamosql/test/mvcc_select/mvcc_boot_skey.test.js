const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot skey', function () {
  runTests('mvcc_boot_skey.sql', path.join(__dirname, 'mvcc_boot_skey.sql'), {
    verify_field_types: true,
  });
});

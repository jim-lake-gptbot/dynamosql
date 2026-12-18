const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot tx', function () {
  runTests('mvcc_boot_tx.sql', path.join(__dirname, 'mvcc_boot_tx.sql'), {
    verify_field_types: true,
  });
  runTests(
    'mvcc_boot_tx_error.sql',
    path.join(__dirname, 'mvcc_boot_tx_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

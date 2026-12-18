const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot tx update', function () {
  runTests(
    'mvcc_boot_tx_update.sql',
    path.join(__dirname, 'mvcc_boot_tx_update.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_tx_update_error.sql',
    path.join(__dirname, 'mvcc_boot_tx_update_error.sql'),
    { allowedErrors: 'SAME_CODE', verify_field_types: true }
  );
});

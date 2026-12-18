const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot tx same pk', function () {
  runTests(
    'mvcc_boot_tx_same_pk.sql',
    path.join(__dirname, 'mvcc_boot_tx_same_pk.sql'),
    { verify_field_types: true }
  );
});

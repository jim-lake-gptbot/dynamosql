const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot duplicate batch updates', function () {
  runTests(
    'mvcc_boot_dup_batch.sql',
    path.join(__dirname, 'mvcc_boot_dup_batch.sql'),
    { checkChanged: true, verify_field_types: true }
  );
});

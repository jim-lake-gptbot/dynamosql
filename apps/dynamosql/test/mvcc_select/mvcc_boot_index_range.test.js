const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('mvcc boot index range', function () {
  runTests(
    'mvcc_boot_index_range_select.sql',
    path.join(__dirname, 'mvcc_boot_index_range_select.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_index_range_dml.sql',
    path.join(__dirname, 'mvcc_boot_index_range_dml.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_index_range_tx.sql',
    path.join(__dirname, 'mvcc_boot_index_range_tx.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_index_covering.sql',
    path.join(__dirname, 'mvcc_boot_index_covering.sql'),
    { verify_field_types: true }
  );
  runTests(
    'mvcc_boot_index_unique_move.sql',
    path.join(__dirname, 'mvcc_boot_index_unique_move.sql'),
    { verify_field_types: true }
  );
});

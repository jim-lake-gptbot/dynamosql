const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Delete', function () {
  runTests('delete.sql', path.join(__dirname, 'delete.sql'), {
    verify_field_types: true,
  });
  runTests('multi_table.sql', path.join(__dirname, 'multi_table.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests(
    'delete_edge_cases.sql',
    path.join(__dirname, 'delete_edge_cases.sql'),
    { verify_field_types: true }
  );
  runTests('order_limit.sql', path.join(__dirname, 'order_limit.sql'), {
    checkChanged: true,
    verify_field_types: true,
  });
  runTests('delete_alias.sql', path.join(__dirname, 'delete_alias.sql'), {
    verify_field_types: true,
  });
  runTests(
    'delete_native_raw.sql',
    path.join(__dirname, 'delete_native_raw.sql'),
    { verify_field_types: true }
  );
});

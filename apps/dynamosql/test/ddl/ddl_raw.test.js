const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('DDL raw fixtures', function () {
  runTests(
    'ctas.sql',
    path.join(__dirname, 'ctas.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'ctas_select.sql',
    path.join(__dirname, 'ctas_select.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'ctas_error.sql',
    path.join(__dirname, 'ctas_error.sql'),
    { allowedErrors: 'SAME_CODE', timeout: 30000, verify_field_types: true },
    true
  );
  runTests(
    'create_variations.sql',
    path.join(__dirname, 'create_variations.sql'),
    { timeout: 30000, verify_field_types: true },
    true
  );
});

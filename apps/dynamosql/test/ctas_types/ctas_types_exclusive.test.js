const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('CTAS types exclusive', function () {
  runTests(
    'control_cast_functions.sql',
    path.join(__dirname, 'control_cast_functions.sql'),
    { timeout: 30000, verify_field_types: true }
  );
});

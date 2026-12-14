const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Expression globals', function () {
  runTests('variables.sql', path.join(__dirname, 'variables.sql'), {
    verify_field_types: true,
  });
});

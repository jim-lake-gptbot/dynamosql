const { runTests } = require('../test_sql_helper');
const fs = require('node:fs');
const path = require('node:path');

describe('CTAS types', function () {
  const files = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith('.sql') && f !== 'control_cast_functions.sql')
    .sort();
  for (const file of files) {
    runTests(file, path.join(__dirname, file), {
      timeout: 30000,
      verify_field_types: true,
    });
  }
});

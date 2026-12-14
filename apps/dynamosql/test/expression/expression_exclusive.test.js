const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Expression exclusive', function () {
  runTests(
    'collation_temporal_misc.sql',
    path.join(__dirname, 'collation_temporal_misc.sql'),
    { verify_field_types: true }
  );
});

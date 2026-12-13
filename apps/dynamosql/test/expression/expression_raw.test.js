const { runTests } = require('../test_sql_helper');
const path = require('node:path');

describe('Expression raw', function () {
  runTests('functions.sql', path.join(__dirname, 'functions.sql'), {
    verify_field_types: true,
  });
  runTests('like_escape.sql', path.join(__dirname, 'like_escape.sql'), {
    verify_field_types: true,
  });
  runTests('between.sql', path.join(__dirname, 'between.sql'), {
    verify_field_types: true,
  });
});

import { createRequire } from 'module';

const require = createRequire(import.meta.url);
// NODE_SQL_PARSER_BUILD selects another build, such as bench-results/peggy-build/mysql.js.
// Unset, it loads the release build.
export const { Parser } = require(process.env.NODE_SQL_PARSER_BUILD ?? '../../../build/mysql.js');

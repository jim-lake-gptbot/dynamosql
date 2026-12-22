// MySQL Node bundles that use Peggy only. The fast parser is left out entirely.
// Output goes to bench-results/peggy-build/ so build/ and umd/ are not touched.
const path = require('path')

// Must be set before rollup.config.js is evaluated, because it reads the flag at load time.
process.env.NODE_SQL_PARSER_PEGGY_ONLY = '1'
const mysql = require('./rollup.mysql.config.js')

const outDir = path.join(__dirname, 'bench-results', 'peggy-build')
module.exports = {
  ...mysql,
  output: mysql.output.map(output => ({
    ...output,
    file: path.join(outDir, path.basename(output.file)),
  })),
}

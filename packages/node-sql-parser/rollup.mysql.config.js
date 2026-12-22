// Use the same Node CJS and ESM outputs and plugins as the full release.
const configs = require('./rollup.config.js')
const mysql = configs.filter(({ output }) =>
  Array.isArray(output) && output.some(({ file }) => file === 'build/mysql.mjs'),
)
if (mysql.length !== 1) throw new Error('Expected exactly one MySQL Node bundle configuration')
module.exports = mysql[0]

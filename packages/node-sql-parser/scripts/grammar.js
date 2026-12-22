const fs = require('fs')
const path = require('path')

const GRAMMAR_DIR = path.resolve(__dirname, '../pegjs')
// Every dialect with a grammar at pegjs/<dialect>.pegjs.
const DIALECTS = [
  'athena',
  'bigquery',
  'db2',
  'flinksql',
  'hive',
  'mariadb',
  'mysql',
  'noql',
  'postgresql',
  'redshift',
  'snowflake',
  'sqlite',
  'transactsql',
  'trino',
]
// A whole line of the form: @import 'common/symbol.pegjs';  (leading indent is kept)
const IMPORT_LINE = /^([ \t]*)@import[ \t]+'([^']+)';?[ \t]*$/gm

// A whole line of the form: @inline 'src/optimizer-hints.js';  Only mysql.pegjs uses it. The file
// is pasted into the grammar's initializer block, so its `export ` keywords are removed. Paths are
// relative to the package root.
const INLINE_LINE = /^([ \t]*)@inline[ \t]+'([^']+)';?[ \t]*$/gm
const PACKAGE_DIR = path.resolve(GRAMMAR_DIR, '..')

// Inline every @import'ed fragment and every @inline'd module. Fragment paths are relative to pegjs/.
const renderGrammar = (source) => source
  .replace(IMPORT_LINE, (_, indent, file) => {
    const fragment = fs.readFileSync(path.join(GRAMMAR_DIR, file), 'utf8')
    return indent + renderGrammar(fragment)
  })
  .replace(INLINE_LINE, (_, indent, file) => {
    const code = fs.readFileSync(path.join(PACKAGE_DIR, file), 'utf8')
    return code.replace(/^export /gm, '').split('\n').map(line => (line ? indent + line : line)).join('\n')
  })

const dialectGrammar = (dialect) => renderGrammar(
  fs.readFileSync(path.join(GRAMMAR_DIR, `${dialect}.pegjs`), 'utf8'),
)

module.exports = { DIALECTS, GRAMMAR_DIR, renderGrammar, dialectGrammar }

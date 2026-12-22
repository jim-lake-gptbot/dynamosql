// Representative guard cases for `npm run test:mysql:quick`. Each accepted SQL goes through the release
// astify and the generated isAST guard (via eachAst). Each rejected SQL must throw a SyntaxError.
// The SQL was checked against MySQL 8.4 in a scratch database: every accepted statement is accepted and
// every rejected statement is rejected there. The list covers each group in the guard audit:
// quoted qualifiers, @1 variables, SELECT ALL/DISTINCTROW, LIMIT ?, BEGIN WORK, SET CHARSET, parenthesized
// FROM joins, INSERT priority, LIMIT max bigint and ALTER ... CHANGE column1.
// Usage: node --import tsx difftest/quick-guard-cases.mts (also run by quick.mts)

import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { isAST } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'

const ACCEPTED = [
  'SELECT `x`.a FROM t x',
  'CREATE DATABASE `db 1`',
  'SELECT @1',
  'SELECT ALL 1',
  'SELECT DISTINCTROW 1',
  'SELECT 1 FROM t LIMIT ?',
  'BEGIN WORK',
  'begin work',
  'SET CHARSET utf8mb4',
  'SELECT * FROM (a JOIN b ON a.x = b.x)',
  'INSERT LOW_PRIORITY INTO t (a) VALUES (1)',
  'SELECT 1 FROM t LIMIT 18446744073709551615',
  'ALTER TABLE t CHANGE column1 y INT',
]

const REJECTED = [
  'SELECT a FROM t WHERE a = 1, b = 2',
  'INSERT QUICK INTO t (a) VALUES (1)',
  'SELECT 1 FROM t LIMIT 18446744073709551616',
  'SELECT 1 GO SELECT 2',
]

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { Parser } = (await import(pathToFileURL(candidatePath()).href)) as {
  Parser: new () => { astify: (sql: string, opts: unknown) => unknown }
}
const parser = new Parser()
const failures: string[] = []

for (const sql of ACCEPTED) {
  let ast: unknown
  try {
    ast = parser.astify(sql, { database: 'MySQL' })
  } catch (err) {
    failures.push(`rejected, expected accepted: ${JSON.stringify(sql)} (${err instanceof Error ? err.message : String(err)})`)
    continue
  }
  if (!eachAst(ast).every((stmt) => isAST(stmt))) failures.push(`isAST fails: ${JSON.stringify(sql)}`)
}

for (const sql of REJECTED) {
  try {
    parser.astify(sql, { database: 'MySQL' })
    failures.push(`accepted, expected rejected: ${JSON.stringify(sql)}`)
  } catch (err) {
    if (!(err instanceof Error) || err.name !== 'SyntaxError') {
      failures.push(`unexpected ${err instanceof Error ? err.name : typeof err} for ${JSON.stringify(sql)}`)
    }
  }
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  console.error(`rerun: node --import tsx difftest/quick-guard-cases.mts (in ${PKG})`)
  process.exitCode = 1
} else {
  console.log(`guard cases: ${ACCEPTED.length} accepted with isAST, ${REJECTED.length} rejected`)
}

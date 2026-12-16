const { expect } = require('chai');
const { createSession } = require('../../src/session');
const { sessionOptions } = require('../test_sql_helper');

const STATEMENTS = [
  'INSERT INTO performance_schema.sessions (SESSION_ID) VALUES (1)',
  'UPDATE performance_schema.global_status SET VARIABLE_VALUE = 1',
  'DELETE FROM performance_schema.sessions',
  'CREATE TABLE performance_schema.t (id INT)',
  'DROP TABLE performance_schema.sessions',
  'ALTER TABLE performance_schema.sessions ADD COLUMN x INT',
];

describe('performance_schema read-only', function () {
  let session;
  before(() => {
    session = createSession(sessionOptions());
  });
  after(() => {
    session.destroy();
  });
  STATEMENTS.forEach((sql) => {
    it(sql, async function () {
      this.timeout(15000);
      const err = await new Promise((resolve) => {
        session.query({ sql }, (e) => resolve(e));
      });
      expect(err, sql).to.not.equal(null);
      expect(err.code).to.equal('ER_DBACCESS_DENIED_ERROR');
    });
  });
});

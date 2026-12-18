const { expect } = require('chai');
const Parser = require('../src/parser').default

describe('astify respects overridden parse methods', () => {
  const originalParse = Parser.prototype.parse
  const sql = 'select id from t1'

  afterEach(() => {
    Parser.prototype.parse = originalParse
  })

  it('calls a replaced Parser.prototype.parse exactly once and returns its AST', () => {
    const sentinel = { ast: { type: 'select', from: 'override' } }
    let calls = 0
    Parser.prototype.parse = function override() {
      calls++
      return sentinel
    }
    try {
      const ast = new Parser().astify(sql)
      expect(calls).to.equal(1)
      expect(ast).to.equal(sentinel.ast)
    } finally {
      Parser.prototype.parse = originalParse
    }
  })

  it('propagates an error thrown by a replaced Parser.prototype.parse', () => {
    let calls = 0
    Parser.prototype.parse = function override() {
      calls++
      throw new Error('override failure')
    }
    try {
      expect(() => new Parser().astify(sql)).to.throw('override failure')
      expect(calls).to.equal(1)
    } finally {
      Parser.prototype.parse = originalParse
    }
  })

  it('calls a subclass parse override exactly once', () => {
    let calls = 0
    class Sub extends Parser {
      parse(input, opt) {
        calls++
        return super.parse(input, opt)
      }
    }
    const ast = new Sub().astify(sql)
    expect(calls).to.equal(1)
    expect(ast.type).to.equal('select')
  })

  it('calls an instance parse override exactly once', () => {
    let calls = 0
    const parser = new Parser()
    parser.parse = function override() {
      calls++
      return { ast: { type: 'select', from: 'instance' } }
    }
    const ast = parser.astify(sql)
    expect(calls).to.equal(1)
    expect(ast).to.deep.equal({ type: 'select', from: 'instance' })
  })

  it('keeps the unmodified MySQL fast route producing a usable AST', () => {
    const parser = new Parser()
    const ast = parser.astify(sql)
    expect(parser.sqlify(ast)).to.match(/^SELECT/i)
  })

  it('does not route other dialects through the MySQL fast path', () => {
    const parser = new Parser()
    const ast = parser.astify('select id from t1', { database: 'postgresql' })
    expect(ast.type).to.equal('select')
  })
})

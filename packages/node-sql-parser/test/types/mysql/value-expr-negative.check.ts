import type { ValueExpr, NumberValueExpr, BoolValueExpr, NullValueExpr, StringValueExpr, Binary } from './mysql';

// Positive: each payload matches its discriminator.
export const okBool: BoolValueExpr = { type: 'bool', value: true };
export const okNull: NullValueExpr = { type: 'null', value: null };
export const okNumber: NumberValueExpr = { type: 'number', value: '0.50' };
export const okString: StringValueExpr = { type: 'single_quote_string', value: 'a' };
export const okValue: ValueExpr = { type: 'bool', value: false };

// Negative: a bool node cannot carry the string "false".
// @ts-expect-error bool payload must be a boolean
export const boolString: ValueExpr = { type: 'bool', value: 'false' };

// Negative: a null node cannot carry the string "null".
// @ts-expect-error null payload must be null
export const nullString: ValueExpr = { type: 'null', value: 'null' };

// Negative: a number node cannot carry a boolean.
// @ts-expect-error number payload must be a number or a decimal string
export const numberBool: ValueExpr = { type: 'number', value: true };

// Negative: a string node cannot carry a number.
// @ts-expect-error string payload must be a string
export const stringNumber: ValueExpr = { type: 'single_quote_string', value: 7 };

// Negative: a binary_expr must have a right operand.
// @ts-expect-error Binary requires right
export const noRight: Binary = { type: 'binary_expr', operator: '+', left: { type: 'number', value: 1 } };

// Negative: Select.where cannot be a plain string.
import type { Select } from './mysql';
// @ts-expect-error where must be an expression node or null
export const whereString: Select['where'] = 'a = 1';

// Negative: ExprList.value must be an array or null.
import type { ExprList } from './mysql';
// @ts-expect-error ExprList.value must be an array
export const exprListString: ExprList = { type: 'expr_list', value: 'x' };

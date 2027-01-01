import { exactDecimalText } from '../helpers/sql_conversion';

export class SQLDecimal {
  readonly coefficient: bigint;
  readonly scale: number;

  constructor(coefficient: bigint, scale: number) {
    this.coefficient = coefficient;
    this.scale = scale;
  }

  toString(): string {
    return exactDecimalText(this.coefficient, this.scale);
  }

  toNumber(): number {
    return Number(`${this.coefficient}e-${this.scale}`);
  }
}

import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export interface VersionQuery {
  table: string;
  keyCondition: string;
  filter?: string;
  projection?: string;
  names: Record<string, string>;
  values: Record<string, AttributeValue>;
  forward?: boolean;
}

export class ExpressionNames {
  readonly names: Record<string, string> = {};
  readonly values: Record<string, AttributeValue> = {};
  private readonly nameIds = new Map<string, string>();
  private valueCount = 0;

  name(attr: string): string {
    let id = this.nameIds.get(attr);
    if (id === undefined) {
      id = `#n${this.nameIds.size}`;
      this.nameIds.set(attr, id);
      this.names[id] = attr;
    }
    return id;
  }
  value(attr: AttributeValue): string {
    const id = `:v${this.valueCount++}`;
    this.values[id] = attr;
    return id;
  }
  num(value: number | bigint): string {
    return this.value({ N: String(value) });
  }
  str(value: string): string {
    return this.value({ S: value });
  }
  projection(attrs: Iterable<string>): string {
    return [...new Set(attrs)].map((attr) => this.name(attr)).join(', ');
  }
}

import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export type PathSegment = string | number;

export interface ExpressionBuilder {
  names: Record<string, string>;
  values: Record<string, AttributeValue>;
  name(attr: string): string;
  value(av: AttributeValue): string;
  path(segments: PathSegment[]): string;
}

export function createExpressionBuilder(): ExpressionBuilder {
  const names: Record<string, string> = {};
  const values: Record<string, AttributeValue> = {};
  const placeholderByName = new Map<string, string>();

  function name(attr: string): string {
    const existing = placeholderByName.get(attr);
    if (existing !== undefined) {
      return existing;
    }
    const placeholder = `#n${placeholderByName.size}`;
    placeholderByName.set(attr, placeholder);
    names[placeholder] = attr;
    return placeholder;
  }

  function value(av: AttributeValue): string {
    const placeholder = `:v${Object.keys(values).length}`;
    values[placeholder] = av;
    return placeholder;
  }

  function path(segments: PathSegment[]): string {
    if (typeof segments[0] !== 'string') {
      throw new Error('Expression path must start with a string segment');
    }
    let result = '';
    for (const segment of segments) {
      if (typeof segment === 'number') {
        result += `[${Math.round(segment)}]`;
      } else {
        result += result === '' ? name(segment) : `.${name(segment)}`;
      }
    }
    return result;
  }

  return { names, values, name, value, path };
}

import { COLLATIONS } from '../constants/mysql';
import { SQLError } from '../error';

import * as Engine from './engine';
import { cellConvert } from './engine/helpers/cell_convert';
import { CHARSET_DEFAULT_COLLATION_MAP, getCharset } from './helpers/charset';
import { getCollation } from './helpers/collation';
import { convertColumnDef } from './helpers/column_def';
import { indexKeyParts } from './helpers/index_key_parts';
import { evaluateCell } from './helpers/run_value';
import {
  loadTableDefinition,
  removeIndex,
  toKeyList,
  validateTableDefinition,
} from './helpers/table_definition';
import { isUniqueConstraint, uniqueIndexName } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';

import type {
  ColumnDefParam,
  CreateTableParams,
  IndexKeyPart,
  IndexType,
  UniqueDefParam,
} from './engine';
import type { AffectedResult, HandlerParams } from './handler_types';
import type {
  Alter,
  CreateColumnDefinition,
  ExpressionValue,
} from 'node-sql-parser/build/mysql';

export async function query(
  params: HandlerParams<Alter>
): Promise<AffectedResult | undefined> {
  const { ast, dynamodb, session, signal } = params;
  const firstTable = ast.table[0];
  const dbRaw = firstTable && 'db' in firstTable ? firstTable.db : null;
  const database = dbRaw ?? session.getCurrentDatabase();
  const table =
    firstTable && 'table' in firstTable ? firstTable.table : undefined;
  if (!database) {
    throw new SQLError('no_current_database');
  }
  if (!table) {
    throw new SQLError('bad_table_name');
  }
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const definition = await loadTableDefinition({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const isMemory = engine === Engine.getEngineByName('memory');
  const isTemp = session.getTempTable(database, table) !== undefined;
  let renameTarget: { database: string | null; table: string } | undefined;
  let explicitCollation: COLLATIONS | undefined;
  let charsetCollation: COLLATIONS | undefined;
  const unprefixedKeyNames = new Set<string>();

  const original = definition.column_list.slice();
  const originalByName = new Map(
    original.map((col) => [col.name.toLowerCase(), col])
  );
  const originalNames = new Map(original.map((col) => [col, col.name]));
  const successor = new Map<ColumnDefParam, ColumnDefParam | null>();
  const addedKeyNames = new Map<UniqueDefParam, string[]>();
  let addedPrimary: string[] | null = null;

  for (const entry of ast.expr) {
    const parsed = entry as ParsedClause;
    const clauses: ParsedClause[] = Array.isArray(parsed.columns)
      ? (parsed.columns as ParsedClause[]).map((sub) => ({
          action: parsed.action,
          ...sub,
        }))
      : [parsed];
    for (const clause of clauses) {
      const { action, resource, keyword } = clause;
      if (resource === 'column') {
        const columnName = String((clause.column as { column: string }).column);
        if (action === 'rename') {
          const origin = findOriginal(
            originalByName,
            String((clause.old_column as { column: string }).column),
            'column_not_found'
          );
          const current = currentOf(origin, successor, 'column_not_found');
          current.name = columnName;
          successor.set(origin, current);
        } else if (action === 'drop') {
          const origin = findOriginal(
            originalByName,
            columnName,
            'ER_CANT_DROP_FIELD_OR_KEY'
          );
          const current = currentOf(
            origin,
            successor,
            'ER_CANT_DROP_FIELD_OR_KEY'
          );
          if (definition.column_list.length === 1) {
            throw new SQLError({ err: 'ER_CANT_REMOVE_ALL_FIELDS' });
          }
          definition.column_list = definition.column_list.filter(
            (col) => col !== current
          );
          successor.set(origin, null);
        } else if (action === 'drop default') {
          const column = currentOf(
            findOriginal(originalByName, columnName, 'column_not_found'),
            successor,
            'column_not_found'
          );
          column.default = undefined;
          column.defaultExpr = undefined;
          column.defaultNow = undefined;
        } else if (action === 'set default') {
          const column = currentOf(
            findOriginal(originalByName, columnName, 'column_not_found'),
            successor,
            'column_not_found'
          );
          const node = clause.default as {
            parentheses?: boolean;
            type?: string;
          };
          const literal = [
            'number',
            'null',
            'bool',
            'single_quote_string',
            'double_quote_string',
          ].includes(node.type ?? '');
          if (node.parentheses && !literal) {
            column.default = undefined;
            column.defaultExpr = node as ExpressionValue;
            column.defaultNow = undefined;
          } else {
            const source = await evaluateCell(node, { session, signal });
            column.default = cellConvert(source, column as never, {
              strict: true,
              singleRow: true,
              ignore: false,
              timeZone: session.timeZone,
            });
            column.defaultExpr = undefined;
            column.defaultNow = undefined;
          }
        } else if (
          action === 'add' ||
          action === 'change' ||
          action === 'modify'
        ) {
          const column = await convertColumnDef({
            def: clause as unknown as CreateColumnDefinition,
            collation: definition.collation,
            session,
            signal,
            isMemory,
          });
          if (
            column.nullable &&
            column.default === undefined &&
            column.defaultExpr === undefined &&
            !column.defaultNow
          ) {
            column.default = null;
          }
          const oldName =
            action === 'add'
              ? undefined
              : String(
                  (clause.old_column as { column: string } | undefined)
                    ?.column ?? columnName
                );
          const origin =
            oldName === undefined
              ? undefined
              : findOriginal(originalByName, oldName, 'column_not_found');
          let position = definition.column_list.length;
          if (origin) {
            const previous = currentOf(origin, successor, 'column_not_found');
            position = definition.column_list.indexOf(previous);
            definition.column_list = definition.column_list.filter(
              (col) => col !== previous
            );
            successor.set(origin, column);
          }
          const suffix = clause.suffix as {
            keyword?: string;
            expr?: { column: string };
          } | null;
          if (suffix?.keyword === 'FIRST') {
            definition.column_list.unshift(column);
          } else if (suffix?.keyword) {
            const afterName = String(suffix.expr?.column).toLowerCase();
            const afterIndex = definition.column_list.findIndex(
              (col) => col.name.toLowerCase() === afterName
            );
            if (afterIndex < 0) {
              throw new SQLError({
                err: 'column_not_found',
                args: [suffix.expr?.column],
              });
            }
            definition.column_list.splice(afterIndex + 1, 0, column);
          } else {
            definition.column_list.splice(position, 0, column);
          }
          if (clause.primary_key) {
            if (definition.primary_key.length > 0 || addedPrimary) {
              throw new SQLError({ err: 'ER_MULTIPLE_PRI_KEY' });
            }
            addedPrimary = [column.name];
            definition.primaryType = null;
            unprefixedKeyNames.add(column.name.toLowerCase());
          }
          if (clause.unique) {
            unprefixedKeyNames.add(column.name.toLowerCase());
            const key: UniqueDefParam = {
              name: uniqueIndexName(
                null,
                [column.name],
                indexNames(definition)
              ),
              key_list: [],
              type: null,
            };
            addedKeyNames.set(key, [column.name]);
            definition.unique_list.push(key);
          }
        } else {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
      } else if (resource === 'index' && action === 'add') {
        const word = String(keyword ?? '').toLowerCase();
        const options = clause.index_options;
        if (
          word.startsWith('fulltext') ||
          word.startsWith('spatial') ||
          !indexVisible(options) ||
          indexComment(options) !== null
        ) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        const name = (clause.index as string | undefined) ?? null;
        const names = keyPartNames(
          indexKeyParts(clause.definition as never),
          unprefixedKeyNames
        );
        const key: UniqueDefParam = {
          name: uniqueIndexName(name, names, indexNames(definition)),
          key_list: [],
          type: indexType(clause.index_type, options),
        };
        if (key.name.toLowerCase() === 'primary') {
          throw new SQLError({
            err: 'ER_WRONG_NAME_FOR_INDEX',
            args: [key.name],
          });
        }
        addedKeyNames.set(key, names);
        if (word.startsWith('unique')) {
          definition.unique_list.push(key);
        } else {
          definition.index_list.push(key);
        }
      } else if (resource === 'index' && action === 'rename') {
        const from = String(clause.old_index);
        const to = String(clause.index);
        const key = [...definition.unique_list, ...definition.index_list].find(
          (item) => item.name.toLowerCase() === from.toLowerCase()
        );
        if (!key) {
          throw new SQLError({ err: 'ER_KEY_DOES_NOT_EXITS', args: [from] });
        }
        if (to.toLowerCase() === 'primary') {
          throw new SQLError({ err: 'ER_WRONG_NAME_FOR_INDEX', args: [to] });
        }
        key.name = to;
      } else if (
        (resource === 'index' && action === 'drop') ||
        (resource === 'key' &&
          action === 'drop' &&
          keyword !== 'primary key' &&
          keyword !== 'foreign key')
      ) {
        const name = String(resource === 'index' ? clause.index : clause.key);
        if (
          name.toLowerCase() === 'primary' &&
          definition.primary_key.length > 0
        ) {
          definition.primary_key = [];
          definition.primaryType = null;
        } else {
          removeIndex(definition, name);
        }
      } else if (
        resource === 'key' &&
        action === 'drop' &&
        keyword === 'primary key'
      ) {
        if (definition.primary_key.length === 0) {
          throw new SQLError({
            err: 'ER_CANT_DROP_FIELD_OR_KEY',
            args: ['PRIMARY'],
          });
        }
        definition.primary_key = [];
        definition.primaryType = null;
      } else if (resource === 'constraint' && action === 'add') {
        const def = clause.create_definitions as {
          constraint_type: string;
          constraint: string | null;
          index?: string | null;
          index_type?: unknown;
          definition: unknown[];
          index_options?: unknown[] | null;
        };
        if (def.constraint_type === 'primary key') {
          if (definition.primary_key.length > 0 || addedPrimary) {
            throw new SQLError({ err: 'ER_MULTIPLE_PRI_KEY' });
          }
          const type = indexType(def.index_type, def.index_options);
          if (type === 'btree') {
            throw new SQLError({
              err: 'ER_PK_INDEX_TYPE_UNSUPPORTED',
              args: ['BTREE'],
            });
          }
          addedPrimary = keyPartNames(
            indexKeyParts(def.definition as never),
            unprefixedKeyNames
          );
          definition.primaryType = type;
        } else if (isUniqueConstraint(def.constraint_type)) {
          const names = keyPartNames(
            indexKeyParts(def.definition as never),
            unprefixedKeyNames
          );
          const key: UniqueDefParam = {
            name: uniqueIndexName(
              def.index ?? def.constraint ?? null,
              names,
              indexNames(definition)
            ),
            key_list: [],
            type: indexType(def.index_type, def.index_options),
          };
          addedKeyNames.set(key, names);
          definition.unique_list.push(key);
        } else {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
      } else if (
        resource === 'keys' ||
        resource === 'force' ||
        resource === 'lock'
      ) {
        continue;
      } else if (resource === 'algorithm') {
        const algorithm = clause.algorithm as string;
        if (algorithm === 'INPLACE' || algorithm === 'INSTANT') {
          throw new SQLError({
            err: 'ER_ALTER_OPERATION_NOT_SUPPORTED',
            args: [`ALGORITHM=${algorithm}`, 'ALGORITHM=COPY'],
          });
        }
      } else if (resource === 'table' && action === 'rename') {
        renameTarget = {
          database:
            typeof clause.database === 'string' ? clause.database : null,
          table: String(clause.table),
        };
      } else if (action === 'convert' && resource === 'charset') {
        const next = clause.collate
          ? collationFrom(clause.collate)
          : CHARSET_DEFAULT_COLLATION_MAP[getCharset(String(clause.charset))];
        definition.collation = next;
        for (const column of definition.column_list) {
          if (column.collation && column.collation !== COLLATIONS.BINARY) {
            column.collation = next;
          }
        }
      } else if (resource === 'engine') {
        const engineName = String(clause.engine).toLowerCase();
        if (engineName !== 'memory' && !(isTemp && engineName === 'innodb')) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
      } else if (resource === 'auto_increment') {
        definition.autoIncrementStart = BigInt(clause.auto_increment as number);
      } else if (resource === 'comment') {
        const quoted = String(clause.comment);
        const quote = quoted[0] ?? '';
        definition.comment = quoted
          .slice(1, -1)
          .replaceAll(quote + quote, quote);
      } else if (resource === 'stats_persistent' || resource === 'pack_keys') {
        continue;
      } else if (
        resource === 'charset' ||
        resource === 'character set' ||
        resource === 'default charset' ||
        resource === 'default character set'
      ) {
        const charsetNode = clause[resource] as { value: string };
        charsetCollation =
          CHARSET_DEFAULT_COLLATION_MAP[getCharset(charsetNode.value)];
      } else if (resource === 'collate' || resource === 'default collate') {
        explicitCollation = collationFrom(clause[resource]);
      } else {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
    }
  }

  definition.primary_key =
    addedPrimary ??
    remapNames(definition.primary_key, originalByName, successor);
  if (definition.primary_key.length === 0) {
    definition.primaryType = null;
  }
  definition.unique_list = remapKeys(
    definition.unique_list,
    definition.column_list,
    originalByName,
    successor,
    addedKeyNames
  );
  definition.index_list = remapKeys(
    definition.index_list,
    definition.column_list,
    originalByName,
    successor,
    addedKeyNames
  );

  const oldNames = new Map<ColumnDefParam, string>();
  for (const [origin, next] of successor) {
    const oldName = originalNames.get(origin);
    if (
      next &&
      oldName !== undefined &&
      oldName.toLowerCase() !== next.name.toLowerCase()
    ) {
      oldNames.set(next, oldName);
    }
  }
  definition.column_list = definition.column_list.map((col) => {
    const oldName = oldNames.get(col);
    return oldName === undefined ? col : { ...col, oldName };
  });
  if (explicitCollation !== undefined) {
    definition.collation = explicitCollation;
  } else if (charsetCollation !== undefined) {
    definition.collation = charsetCollation;
  }
  validateTableDefinition({
    column_list: definition.column_list,
    primary_key: definition.primary_key,
    unique_list: definition.unique_list,
    index_list: definition.index_list,
    isMemory,
    unprefixedKeyNames,
  });
  if (renameTarget?.database) {
    const targetName = renameTarget.database.toLowerCase();
    if (
      targetName === 'information_schema' ||
      targetName === 'performance_schema' ||
      targetName === '_dynamodb'
    ) {
      throw new SQLError({
        err: 'access_denied',
        args: [renameTarget.database],
      });
    }
    const target = await SchemaManager.getDatabase({
      dynamodb,
      session,
      signal,
      database: renameTarget.database,
    });
    if (!target) {
      throw new SQLError({
        err: 'db_not_found',
        args: [renameTarget.database],
      });
    }
  }
  const result = await engine.modifyTable({
    ...definition,
    newTable: renameTarget?.table,
    newDatabase: renameTarget?.database ?? undefined,
    signal,
  });
  if (renameTarget && !isTemp) {
    await SchemaManager.renameTable({
      dynamodb,
      session,
      signal,
      database,
      table,
      newDatabase: renameTarget.database ?? database,
      newTable: renameTarget.table,
    });
  }
  const renameOnly =
    renameTarget !== undefined &&
    ast.expr.every((entry) => (entry as ParsedClause).resource === 'table');
  if (renameOnly && !isTemp) {
    return { affectedRows: 0 };
  }
  return result.affectedRows === undefined
    ? undefined
    : { affectedRows: result.affectedRows };
}

function findOriginal(
  originalByName: ReadonlyMap<string, ColumnDefParam>,
  name: string,
  err: string
): ColumnDefParam {
  const column = originalByName.get(name.toLowerCase());
  if (!column) {
    throw new SQLError({ err, args: [name] });
  }
  return column;
}

function currentOf(
  origin: ColumnDefParam,
  successor: ReadonlyMap<ColumnDefParam, ColumnDefParam | null>,
  err: string
): ColumnDefParam {
  const current = successor.has(origin) ? successor.get(origin) : origin;
  if (!current) {
    throw new SQLError({ err, args: [origin.name] });
  }
  return current;
}

function remapNames(
  names: readonly string[],
  originalByName: ReadonlyMap<string, ColumnDefParam>,
  successor: ReadonlyMap<ColumnDefParam, ColumnDefParam | null>
): string[] {
  return names.flatMap((name) => {
    const origin = originalByName.get(name.toLowerCase());
    const next =
      origin && (successor.has(origin) ? successor.get(origin) : origin);
    return next ? [next.name] : [];
  });
}

function remapKeys(
  keys: readonly UniqueDefParam[],
  columns: readonly ColumnDefParam[],
  originalByName: ReadonlyMap<string, ColumnDefParam>,
  successor: ReadonlyMap<ColumnDefParam, ColumnDefParam | null>,
  addedKeyNames: ReadonlyMap<UniqueDefParam, string[]>
): UniqueDefParam[] {
  return keys
    .map((key) => {
      const names =
        addedKeyNames.get(key) ??
        remapNames(
          key.key_list.map((part) => part.name),
          originalByName,
          successor
        );
      return { ...key, key_list: toKeyList(names, columns) };
    })
    .filter((key) => key.key_list.length > 0);
}

function indexNames(definition: CreateTableParams): string[] {
  return [
    ...definition.unique_list.map((key) => key.name),
    ...definition.index_list.map((key) => key.name),
    'PRIMARY',
  ];
}

function keyPartNames(
  parts: IndexKeyPart[],
  unprefixedKeyNames: Set<string>
): string[] {
  return parts.map((part) => {
    if (
      'expression' in part ||
      part.prefixLength !== null ||
      part.direction === 'DESC'
    ) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    unprefixedKeyNames.add(part.column.toLowerCase());
    return part.column;
  });
}

interface ParsedClause {
  action?: string;
  resource?: string;
  keyword?: string;
  [key: string]: unknown;
}

function collationFrom(node: unknown): COLLATIONS {
  return getCollation(
    typeof node === 'string' ? node : (node as { value: string }).value
  );
}

function indexType(indexTypeNode: unknown, options: unknown): IndexType {
  const list = [
    indexTypeNode,
    ...((options as unknown[] | null | undefined) ?? []),
  ] as ({ type?: unknown } | null | undefined)[];
  const found = list.find(
    (opt) => opt?.type === 'btree' || opt?.type === 'hash'
  )?.type;
  return found === 'btree' || found === 'hash' ? found : null;
}

function indexVisible(options: unknown): boolean {
  const list = (options as { type?: string }[] | null | undefined) ?? [];
  return !list.some((opt) => opt.type === 'invisible');
}

function indexComment(options: unknown): string | null {
  const list =
    (options as
      { type?: string; value?: { value: string } }[] | null | undefined) ?? [];
  const found = list.find((opt) => opt.type === 'comment');
  return found?.value?.value ?? null;
}

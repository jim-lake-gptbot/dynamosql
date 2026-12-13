export const CATALOGS_LIST = [
  {
    catalog_name: 'def',
    catalog_description: 'Primary catalog',
    catalog_owner: 'SYSTEM',
  },
] as const;
export const CATALOGS_INFO = {
  isCaseSensitive: false,
  is_open: true,
  columns: [
    {
      name: 'CATALOG_NAME',
      name_lc: 'catalog_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'CATALOG_DESCRIPTION',
      name_lc: 'catalog_description',
      mysqlType: 'VARCHAR' as const,
    },
    {
      name: 'CATALOG_OWNER',
      name_lc: 'catalog_owner',
      mysqlType: 'VARCHAR' as const,
    },
  ],
} as const;
export const SCHEMATA_INFO = {
  isCaseSensitive: false,
  is_open: true,
  columns: [
    {
      name: 'CATALOG_NAME',
      name_lc: 'catalog_name',
      nullable: true,
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'SCHEMA_NAME',
      name_lc: 'schema_name',
      nullable: true,
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'DEFAULT_CHARACTER_SET_NAME',
      name_lc: 'default_character_set_name',
      nullable: true,
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'DEFAULT_COLLATION_NAME',
      name_lc: 'default_collation_name',
      nullable: true,
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'SQL_PATH',
      name_lc: 'sql_path',
      nullable: true,
      mysqlType: 'VARCHAR' as const,
      length: 512,
    },
    {
      name: 'DEFAULT_ENCRYPTION',
      name_lc: 'default_encryption',
      mysqlType: 'CHAR' as const,
      length: 3,
    },
  ],
} as const;
export const TABLES_INFO = {
  isCaseSensitive: false,
  is_open: true,
  columns: [
    {
      name: 'TABLE_CATALOG',
      name_lc: 'table_catalog',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'TABLE_SCHEMA',
      name_lc: 'table_schema',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'TABLE_NAME',
      name_lc: 'table_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'TABLE_TYPE',
      name_lc: 'table_type',
      mysqlType: 'VARCHAR' as const,
      length: 11,
    },
    {
      name: 'ENGINE',
      name_lc: 'engine',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    { name: 'VERSION', name_lc: 'version', mysqlType: 'BIGINT' as const },
    {
      name: 'ROW_FORMAT',
      name_lc: 'row_format',
      mysqlType: 'VARCHAR' as const,
      length: 10,
    },
    { name: 'TABLE_ROWS', name_lc: 'table_rows', mysqlType: 'BIGINT' as const },
    {
      name: 'AVG_ROW_LENGTH',
      name_lc: 'avg_row_length',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'DATA_LENGTH',
      name_lc: 'data_length',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'MAX_DATA_LENGTH',
      name_lc: 'max_data_length',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'INDEX_LENGTH',
      name_lc: 'index_length',
      mysqlType: 'BIGINT' as const,
    },
    { name: 'DATA_FREE', name_lc: 'data_free', mysqlType: 'BIGINT' as const },
    {
      name: 'AUTO_INCREMENT',
      name_lc: 'auto_increment',
      mysqlType: 'VARCHAR' as const,
    },
    {
      name: 'UPDATE_TIME',
      name_lc: 'update_time',
      mysqlType: 'DATETIME' as const,
    },
    {
      name: 'CHECK_TIME',
      name_lc: 'check_time',
      mysqlType: 'DATETIME' as const,
    },
    {
      name: 'TABLE_COLLATION',
      name_lc: 'table_collation',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    { name: 'CHECKSUM', name_lc: 'checksum', mysqlType: 'BIGINT' as const },
    {
      name: 'CREATE_OPTIONS',
      name_lc: 'create_options',
      mysqlType: 'VARCHAR' as const,
      length: 256,
    },
    {
      name: 'TABLE_COMMENT',
      name_lc: 'table_comment',
      mysqlType: 'TEXT' as const,
    },
  ],
} as const;
export const COLUMNS_INFO = {
  isCaseSensitive: false,
  is_open: true,
  columns: [
    {
      name: 'TABLE_CATALOG',
      name_lc: 'table_catalog',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'TABLE_SCHEMA',
      name_lc: 'table_schema',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'TABLE_NAME',
      name_lc: 'table_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'COLUMN_NAME',
      name_lc: 'column_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'ORDINAL_POSITION',
      name_lc: 'ordinal_position',
      mysqlType: 'INT' as const,
    },
    {
      name: 'COLUMN_DEFAULT',
      name_lc: 'column_default',
      mysqlType: 'TEXT' as const,
    },
    {
      name: 'IS_NULLABLE',
      name_lc: 'is_nullable',
      mysqlType: 'VARCHAR' as const,
      length: 3,
    },
    { name: 'DATA_TYPE', name_lc: 'data_type', mysqlType: 'TEXT' as const },
    {
      name: 'CHARACTER_MAXIMUM_LENGTH',
      name_lc: 'character_maximum_length',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'CHARACTER_OCTET_LENGTH',
      name_lc: 'character_octet_length',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'NUMERIC_PRECISION',
      name_lc: 'numeric_precision',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'NUMERIC_SCALE',
      name_lc: 'numeric_scale',
      mysqlType: 'BIGINT' as const,
    },
    {
      name: 'DATETIME_PRECISION',
      name_lc: 'datetime_precision',
      mysqlType: 'INT' as const,
    },
    {
      name: 'CHARACTER_SET_NAME',
      name_lc: 'character_set_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    {
      name: 'COLLATION_NAME',
      name_lc: 'collation_name',
      mysqlType: 'VARCHAR' as const,
      length: 64,
    },
    { name: 'COLUMN_TYPE', name_lc: 'column_type', mysqlType: 'TEXT' as const },
    {
      name: 'COLUMN_KEY',
      name_lc: 'column_key',
      mysqlType: 'CHAR' as const,
      length: 3,
    },
    {
      name: 'EXTRA',
      name_lc: 'extra',
      mysqlType: 'VARCHAR' as const,
      length: 256,
    },
    {
      name: 'PRIVILEGES',
      name_lc: 'privileges',
      mysqlType: 'VARCHAR' as const,
      length: 154,
    },
    {
      name: 'COLUMN_COMMENT',
      name_lc: 'column_comment',
      mysqlType: 'TEXT' as const,
    },
    {
      name: 'GENERATION_EXPRESSION',
      name_lc: 'generation_expression',
      mysqlType: 'TEXT' as const,
    },
    { name: 'SRS_ID', name_lc: 'srs_id', mysqlType: 'INT' as const },
  ],
};

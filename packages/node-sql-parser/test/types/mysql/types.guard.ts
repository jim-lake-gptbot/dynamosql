/*
 * Generated type guards for "mysql.d.ts".
 * WARNING: Do not manually change this file.
 */
import { With, Location, LocationRange, ParseOptions, Option, TableColumnAst, NestedQueryAst, IndexHint, BaseFrom, Join, Values, TableExpr, JoinGroup, LeftmostJoinGroup, OdbcOuterJoinGroup, Dual, From, LimitValue, Limit, OrderBy, LikeEscape, ValueExprCommon, StringValueExpr, NumberValueExpr, BoolValueExpr, NullValueExpr, ValueExpr, StringValue, OriginValue, DefaultValue, QuotedName, NamePart, NumberValue, IntervalExprValue, SeparatorValue, SortDirection, ColumnRefItem, ColumnRef, IndexKeyPart, SetList, InsertReplaceValue, Star, Case, CastTarget, CastCharsetSuffix, Cast, AggrFunc, FunctionNameValue, FunctionName, Function, JsonOnClause, JsonTable, JsonTableColumn, FulltextSearch, Column, Interval, Var, Assign, Binary, Unary, Expr, ExtractFunc, ParamMarker, ExpressionValue, PredicateExpr, ExprList, DateIntervalArgs, PartitionBy, WindowSpec, WindowFrameBound, WindowFrameBetween, WindowFrameClause, AsWindowSpec, NamedWindowExpr, WindowExpr, OptimizerHintTable, OptimizerHintValue, OptimizerHint, OptimizerGenericHint, Select, Insert_Replace, Update, DeleteTableRef, DeleteTableRefList, DeleteTargetNameList, DeleteImplicitTargetList, DeleteSingleFrom, DeleteSingleFromAliased, DeleteSingleFromPartitioned, DeleteSingleFromList, DeleteUsingFromList, DeleteLimitValueList, DeleteTargetNamePairList, DeletePriority, DeleteTargetName, DeleteImplicitTarget, DeleteSingleTableNoUsing, DeleteSingleTableAliased, DeleteSingleTableUsing, DeleteSingleTable, DeleteLimit, DeleteTargets, DeleteFromTargets, Delete, Alter, AlterIndexVisibility, AlterExpr, AlterSetColumnDefault, AlterSetDefault, AlterDropColumnDefault, AlterDropDefault, AlterAddColumnList, AlterKeysSwitch, AlterOrderBy, AlterForce, AlterTablespace, AlterColumnPosition, AlterAddColumn, AlterDropColumn, AlterModifyColumn, AlterChangeColumn, AlterRenameTable, AlterRenameIndex, AlterColumnVisibility, AlterRenameColumn, AlterAddIndex, AlterDropIndex, AlterDropKey, AlterAddConstraint, AlterDropConstraint, AlterEnforcedConstraint, AlterAddPartition, AlterDropPartition, PartitionAll, PartitionItem, AlterOperatePartition, AlterCoalescePartition, TablePartitionBy, TablePartitionByHash, TablePartitionByKey, TablePartitionByRange, TablePartitionByList, PartitionInDefinition, PartitionDefinition, AlterPartitionBy, AlterRemovePartitioning, AlterReorganizePartition, AlterExchangePartition, AlterAddPartitionCount, AlterAlgorithm, AlterLock, AlterCharsetValue, AlterConvertCharset, AlterTableOption, StatsPersistentValue, StatsAutoRecalcValue, PackKeysValue, Use, KeywordComment, CollateExpr, MysqlType, ConvertDataType, DataType, OnUpdateCurrentTimestamp, LiteralNotNull, LiteralNull, ColumnConstraint, ColumnDefinitionOptList, ReferenceDefinition, OnReference, ReferenceOptionValue, CreateColumnDefinition, IndexType, IndexOption, CreateIndexDefinition, FulltextSpatialIndexOption, CreateFulltextSpatialIndexDefinition, ConstraintName, CreateConstraintPrimary, CreateConstraintUnique, CreateConstraintForeign, CreateConstraintCheck, CreateConstraintDefinition, CreateDefinition, CreateTable, DatabaseOption, CreateDatabase, CreateSchema, CreateIndex, CreateView, CreateTrigger, AlterUser, AlterUserAuthOption, AlterUserAuth, CreateUser, Create, TriggerEvent, UserAuthOption, RequireTlsString, RequireTlsList, RequireTlsOrigin, RequireOption, ResourceOption, PasswordOption, TableOption, TableCharsetValue, DropTable, DropDatabase, DropView, DropIndex, DropTrigger, Drop, ShowLogs, ShowStatus, ShowFilter, ShowLike, ShowTables, ShowVariables, ShowSimple, ShowProfile, ShowWarningsErrors, ShowProcedureFunctionStatus, ShowBinlogEvents, ShowCharacterSet, ShowCollationDatabases, ShowColumnsIndexes, ShowCreateTable, ShowCreateView, ShowCreateEvent, ShowCreateTrigger, ShowCreateProcedure, ShowCreateDatabase, ShowGrants, Show, Desc, Explain, Call, SetAssign, SetStatement, SetNames, SetCharset, SetTransaction, SetPassword, SetPasswordValue, Lock, LockTable, Unlock, GrantUser, Grant, BareOrQuotedName, LoadData, LoadDataField, LoadDataLine, Truncate, Optimize, Rename, Transaction, AST } from "./mysql";

export function isWith(obj: unknown): obj is With {
    const typedObj = obj as With
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["name"] !== null &&
            typeof typedObj["name"] === "object" ||
            typeof typedObj["name"] === "function") &&
        typedObj["name"]["type"] === "default" &&
        typeof typedObj["name"]["value"] === "string" &&
        (isNestedQueryAst(typedObj["stmt"]) as boolean ||
            isValues(typedObj["stmt"]) as boolean) &&
        (typedObj["columns"] === null ||
            Array.isArray(typedObj["columns"]) &&
            typedObj["columns"].every((e: any) =>
                isColumnRefItem(e) as boolean
            )) &&
        (typeof typedObj["recursive"] === "undefined" ||
            typedObj["recursive"] === true)
    )
}

export function isLocation(obj: unknown): obj is Location {
    const typedObj = obj as Location
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["line"] === "number" &&
        typeof typedObj["column"] === "number" &&
        typeof typedObj["offset"] === "number"
    )
}

export function isLocationRange(obj: unknown): obj is LocationRange {
    const typedObj = obj as LocationRange
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["source"] === "undefined" ||
            typeof typedObj["source"] === "string" ||
            (typedObj["source"] !== null &&
                typeof typedObj["source"] === "object" ||
                typeof typedObj["source"] === "function") &&
            typeof typedObj["source"]["toString"] === "function") &&
        isLocation(typedObj["start"]) as boolean &&
        isLocation(typedObj["end"]) as boolean
    )
}

export function isParseOptions(obj: unknown): obj is ParseOptions {
    const typedObj = obj as ParseOptions
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["includeLocations"] === "undefined" ||
            typedObj["includeLocations"] === false ||
            typedObj["includeLocations"] === true)
    )
}

export function isOption(obj: unknown): obj is Option {
    const typedObj = obj as Option
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["database"] === "undefined" ||
            typeof typedObj["database"] === "string") &&
        (typeof typedObj["type"] === "undefined" ||
            typeof typedObj["type"] === "string") &&
        (typeof typedObj["trimQuery"] === "undefined" ||
            typedObj["trimQuery"] === false ||
            typedObj["trimQuery"] === true) &&
        (typeof typedObj["parseOptions"] === "undefined" ||
            isParseOptions(typedObj["parseOptions"]) as boolean)
    )
}

export function isTableColumnAst(obj: unknown): obj is TableColumnAst {
    const typedObj = obj as TableColumnAst
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        Array.isArray(typedObj["tableList"]) &&
        typedObj["tableList"].every((e: any) =>
            typeof e === "string"
        ) &&
        Array.isArray(typedObj["columnList"]) &&
        typedObj["columnList"].every((e: any) =>
            typeof e === "string"
        ) &&
        (isValues(typedObj["ast"]) as boolean ||
            isSelect(typedObj["ast"]) as boolean ||
            isInsert_Replace(typedObj["ast"]) as boolean ||
            isUpdate(typedObj["ast"]) as boolean ||
            isDeleteSingleTableNoUsing(typedObj["ast"]) as boolean ||
            isDeleteSingleTableAliased(typedObj["ast"]) as boolean ||
            isDeleteSingleTableUsing(typedObj["ast"]) as boolean ||
            isDeleteTargets(typedObj["ast"]) as boolean ||
            isDeleteFromTargets(typedObj["ast"]) as boolean ||
            isAlter(typedObj["ast"]) as boolean ||
            isUse(typedObj["ast"]) as boolean ||
            isCreateTable(typedObj["ast"]) as boolean ||
            isCreateDatabase(typedObj["ast"]) as boolean ||
            isCreateSchema(typedObj["ast"]) as boolean ||
            isCreateIndex(typedObj["ast"]) as boolean ||
            isCreateView(typedObj["ast"]) as boolean ||
            isCreateTrigger(typedObj["ast"]) as boolean ||
            isAlterUser(typedObj["ast"]) as boolean ||
            isCreateUser(typedObj["ast"]) as boolean ||
            isDropTable(typedObj["ast"]) as boolean ||
            isDropDatabase(typedObj["ast"]) as boolean ||
            isDropView(typedObj["ast"]) as boolean ||
            isDropIndex(typedObj["ast"]) as boolean ||
            isDropTrigger(typedObj["ast"]) as boolean ||
            isShowLogs(typedObj["ast"]) as boolean ||
            isShowStatus(typedObj["ast"]) as boolean ||
            isShowTables(typedObj["ast"]) as boolean ||
            isShowVariables(typedObj["ast"]) as boolean ||
            isShowSimple(typedObj["ast"]) as boolean ||
            isShowProfile(typedObj["ast"]) as boolean ||
            isShowWarningsErrors(typedObj["ast"]) as boolean ||
            isShowProcedureFunctionStatus(typedObj["ast"]) as boolean ||
            isShowBinlogEvents(typedObj["ast"]) as boolean ||
            isShowCharacterSet(typedObj["ast"]) as boolean ||
            isShowCollationDatabases(typedObj["ast"]) as boolean ||
            isShowColumnsIndexes(typedObj["ast"]) as boolean ||
            isShowCreateTable(typedObj["ast"]) as boolean ||
            isShowCreateView(typedObj["ast"]) as boolean ||
            isShowCreateEvent(typedObj["ast"]) as boolean ||
            isShowCreateTrigger(typedObj["ast"]) as boolean ||
            isShowCreateProcedure(typedObj["ast"]) as boolean ||
            isShowCreateDatabase(typedObj["ast"]) as boolean ||
            isShowGrants(typedObj["ast"]) as boolean ||
            isDesc(typedObj["ast"]) as boolean ||
            isExplain(typedObj["ast"]) as boolean ||
            isCall(typedObj["ast"]) as boolean ||
            isSetStatement(typedObj["ast"]) as boolean ||
            isSetNames(typedObj["ast"]) as boolean ||
            isSetCharset(typedObj["ast"]) as boolean ||
            isSetTransaction(typedObj["ast"]) as boolean ||
            isSetPassword(typedObj["ast"]) as boolean ||
            isLock(typedObj["ast"]) as boolean ||
            isUnlock(typedObj["ast"]) as boolean ||
            isGrant(typedObj["ast"]) as boolean ||
            isLoadData(typedObj["ast"]) as boolean ||
            isTruncate(typedObj["ast"]) as boolean ||
            isOptimize(typedObj["ast"]) as boolean ||
            isRename(typedObj["ast"]) as boolean ||
            isTransaction(typedObj["ast"]) as boolean ||
            Array.isArray(typedObj["ast"]) &&
            typedObj["ast"].every((e: any) =>
                isAST(e) as boolean
            )) &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === false ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isNestedQueryAst(obj: unknown): obj is NestedQueryAst {
    const typedObj = obj as NestedQueryAst
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isSelect(typedObj["ast"]) as boolean &&
        (typeof typedObj["_parentheses"] === "undefined" ||
            typedObj["_parentheses"] === false ||
            typedObj["_parentheses"] === true) &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === false ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isIndexHint(obj: unknown): obj is IndexHint {
    const typedObj = obj as IndexHint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["action"] === "USE" ||
            typedObj["action"] === "IGNORE" ||
            typedObj["action"] === "FORCE") &&
        (typedObj["type"] === "INDEX" ||
            typedObj["type"] === "KEY") &&
        (typedObj["for"] === null ||
            typedObj["for"] === "JOIN" ||
            typedObj["for"] === "ORDER BY" ||
            typedObj["for"] === "GROUP BY") &&
        Array.isArray(typedObj["indexes"]) &&
        typedObj["indexes"].every((e: any) =>
            typeof e === "string"
        )
    )
}

export function isBaseFrom(obj: unknown): obj is BaseFrom {
    const typedObj = obj as BaseFrom
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        typeof typedObj["table"] === "string" &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["schema"] === "undefined" ||
            typeof typedObj["schema"] === "string") &&
        (typeof typedObj["addition"] === "undefined" ||
            typedObj["addition"] === false ||
            typedObj["addition"] === true) &&
        typeof typedObj["join"] === "undefined" &&
        typeof typedObj["type"] === "undefined" &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["index_hints"] === "undefined" ||
            Array.isArray(typedObj["index_hints"]) &&
            typedObj["index_hints"].every((e: any) =>
                isIndexHint(e) as boolean
            )) &&
        (typeof typedObj["partition"] === "undefined" ||
            Array.isArray(typedObj["partition"]) &&
            typedObj["partition"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isJoin(obj: unknown): obj is Join {
    const typedObj = obj as Join
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        typeof typedObj["table"] === "string" &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["schema"] === "undefined" ||
            typeof typedObj["schema"] === "string") &&
        (typeof typedObj["addition"] === "undefined" ||
            typedObj["addition"] === false ||
            typedObj["addition"] === true) &&
        typeof typedObj["type"] === "undefined" &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["index_hints"] === "undefined" ||
            Array.isArray(typedObj["index_hints"]) &&
            typedObj["index_hints"].every((e: any) =>
                isIndexHint(e) as boolean
            )) &&
        (typeof typedObj["partition"] === "undefined" ||
            Array.isArray(typedObj["partition"]) &&
            typedObj["partition"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typedObj["join"] === "INNER JOIN" ||
            typedObj["join"] === "LEFT JOIN" ||
            typedObj["join"] === "RIGHT JOIN" ||
            typedObj["join"] === "CROSS JOIN" ||
            typedObj["join"] === "STRAIGHT_JOIN" ||
            typedObj["join"] === "NATURAL JOIN" ||
            typedObj["join"] === "NATURAL LEFT JOIN" ||
            typedObj["join"] === "NATURAL RIGHT JOIN") &&
        (typeof typedObj["using"] === "undefined" ||
            Array.isArray(typedObj["using"]) &&
            typedObj["using"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "default" ||
                    e["type"] === "backticks_quote_string" ||
                    e["type"] === "single_quote_string" ||
                    e["type"] === "double_quote_string") &&
                typeof e["value"] === "string"
            )) &&
        (typeof typedObj["on"] === "undefined" ||
            typedObj["on"] === null ||
            isNestedQueryAst(typedObj["on"]) as boolean ||
            isStringValueExpr(typedObj["on"]) as boolean ||
            isNumberValueExpr(typedObj["on"]) as boolean ||
            isBoolValueExpr(typedObj["on"]) as boolean ||
            isNullValueExpr(typedObj["on"]) as boolean ||
            isColumnRefItem(typedObj["on"]) as boolean ||
            isVar(typedObj["on"]) as boolean ||
            isFunction(typedObj["on"]) as boolean ||
            isCase(typedObj["on"]) as boolean ||
            isAggrFunc(typedObj["on"]) as boolean ||
            isBinary(typedObj["on"]) as boolean ||
            isUnary(typedObj["on"]) as boolean ||
            isCast(typedObj["on"]) as boolean ||
            isExtractFunc(typedObj["on"]) as boolean ||
            isAssign(typedObj["on"]) as boolean ||
            isFulltextSearch(typedObj["on"]) as boolean ||
            isParamMarker(typedObj["on"]) as boolean)
    )
}

export function isValues(obj: unknown): obj is Values {
    const typedObj = obj as Values
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "values" &&
        (isValues(typedObj["values"]) as boolean ||
            Array.isArray(typedObj["values"]) &&
            typedObj["values"].every((e: any) =>
                isExprList(e) as boolean
            )) &&
        (typeof typedObj["prefix"] === "undefined" ||
            typeof typedObj["prefix"] === "string") &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true)
    )
}

export function isTableExpr(obj: unknown): obj is TableExpr {
    const typedObj = obj as TableExpr
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (isValues(typedObj["expr"]) as boolean ||
            isJsonTable(typedObj["expr"]) as boolean ||
            isNestedQueryAst(typedObj["expr"]) as boolean &&
            (typedObj["expr"] !== null &&
                typeof typedObj["expr"] === "object" ||
                typeof typedObj["expr"] === "function") &&
            typeof typedObj["expr"]["parentheses"] === "boolean") &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["prefix"] === "undefined" ||
            typeof typedObj["prefix"] === "string") &&
        (typeof typedObj["column_aliases"] === "undefined" ||
            Array.isArray(typedObj["column_aliases"]) &&
            typedObj["column_aliases"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typeof typedObj["join"] === "undefined" ||
            typedObj["join"] === "INNER JOIN" ||
            typedObj["join"] === "LEFT JOIN" ||
            typedObj["join"] === "RIGHT JOIN" ||
            typedObj["join"] === "CROSS JOIN" ||
            typedObj["join"] === "STRAIGHT_JOIN" ||
            typedObj["join"] === "NATURAL JOIN" ||
            typedObj["join"] === "NATURAL LEFT JOIN" ||
            typedObj["join"] === "NATURAL RIGHT JOIN") &&
        (typeof typedObj["on"] === "undefined" ||
            typedObj["on"] === null ||
            isNestedQueryAst(typedObj["on"]) as boolean ||
            isStringValueExpr(typedObj["on"]) as boolean ||
            isNumberValueExpr(typedObj["on"]) as boolean ||
            isBoolValueExpr(typedObj["on"]) as boolean ||
            isNullValueExpr(typedObj["on"]) as boolean ||
            isColumnRefItem(typedObj["on"]) as boolean ||
            isVar(typedObj["on"]) as boolean ||
            isFunction(typedObj["on"]) as boolean ||
            isCase(typedObj["on"]) as boolean ||
            isAggrFunc(typedObj["on"]) as boolean ||
            isBinary(typedObj["on"]) as boolean ||
            isUnary(typedObj["on"]) as boolean ||
            isCast(typedObj["on"]) as boolean ||
            isExtractFunc(typedObj["on"]) as boolean ||
            isAssign(typedObj["on"]) as boolean ||
            isFulltextSearch(typedObj["on"]) as boolean ||
            isParamMarker(typedObj["on"]) as boolean) &&
        (typeof typedObj["using"] === "undefined" ||
            Array.isArray(typedObj["using"]) &&
            typedObj["using"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "default" ||
                    e["type"] === "backticks_quote_string" ||
                    e["type"] === "single_quote_string" ||
                    e["type"] === "double_quote_string") &&
                typeof e["value"] === "string"
            ))
    )
}

export function isJoinGroup(obj: unknown): obj is JoinGroup {
    const typedObj = obj as JoinGroup
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typedObj["parentheses"] !== null &&
            typeof typedObj["parentheses"] === "object" ||
            typeof typedObj["parentheses"] === "function") &&
        typeof typedObj["parentheses"]["length"] === "number" &&
        Array.isArray(typedObj["joins"]) &&
        typedObj["joins"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typeof typedObj["join"] === "undefined" ||
            typedObj["join"] === "INNER JOIN" ||
            typedObj["join"] === "LEFT JOIN" ||
            typedObj["join"] === "RIGHT JOIN" ||
            typedObj["join"] === "CROSS JOIN" ||
            typedObj["join"] === "STRAIGHT_JOIN" ||
            typedObj["join"] === "NATURAL JOIN" ||
            typedObj["join"] === "NATURAL LEFT JOIN" ||
            typedObj["join"] === "NATURAL RIGHT JOIN") &&
        (typeof typedObj["on"] === "undefined" ||
            typedObj["on"] === null ||
            isNestedQueryAst(typedObj["on"]) as boolean ||
            isStringValueExpr(typedObj["on"]) as boolean ||
            isNumberValueExpr(typedObj["on"]) as boolean ||
            isBoolValueExpr(typedObj["on"]) as boolean ||
            isNullValueExpr(typedObj["on"]) as boolean ||
            isColumnRefItem(typedObj["on"]) as boolean ||
            isVar(typedObj["on"]) as boolean ||
            isFunction(typedObj["on"]) as boolean ||
            isCase(typedObj["on"]) as boolean ||
            isAggrFunc(typedObj["on"]) as boolean ||
            isBinary(typedObj["on"]) as boolean ||
            isUnary(typedObj["on"]) as boolean ||
            isCast(typedObj["on"]) as boolean ||
            isExtractFunc(typedObj["on"]) as boolean ||
            isAssign(typedObj["on"]) as boolean ||
            isFulltextSearch(typedObj["on"]) as boolean ||
            isParamMarker(typedObj["on"]) as boolean) &&
        (typeof typedObj["using"] === "undefined" ||
            Array.isArray(typedObj["using"]) &&
            typedObj["using"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "default" ||
                    e["type"] === "backticks_quote_string" ||
                    e["type"] === "single_quote_string" ||
                    e["type"] === "double_quote_string") &&
                typeof e["value"] === "string"
            ))
    )
}

export function isLeftmostJoinGroup(obj: unknown): obj is LeftmostJoinGroup {
    const typedObj = obj as LeftmostJoinGroup
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typedObj["parentheses"] !== null &&
            typeof typedObj["parentheses"] === "object" ||
            typeof typedObj["parentheses"] === "function") &&
        typeof typedObj["parentheses"]["length"] === "number" &&
        Array.isArray(typedObj["joins"]) &&
        typedObj["joins"].every((e: any) =>
            isFrom(e) as boolean
        )
    )
}

export function isOdbcOuterJoinGroup(obj: unknown): obj is OdbcOuterJoinGroup {
    const typedObj = obj as OdbcOuterJoinGroup
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        typedObj["odbc_outer_join"] === true &&
        (typeof typedObj["join"] === "undefined" ||
            typedObj["join"] === "INNER JOIN" ||
            typedObj["join"] === "LEFT JOIN" ||
            typedObj["join"] === "RIGHT JOIN" ||
            typedObj["join"] === "CROSS JOIN" ||
            typedObj["join"] === "STRAIGHT_JOIN" ||
            typedObj["join"] === "NATURAL JOIN" ||
            typedObj["join"] === "NATURAL LEFT JOIN" ||
            typedObj["join"] === "NATURAL RIGHT JOIN") &&
        (typeof typedObj["on"] === "undefined" ||
            typedObj["on"] === null ||
            isNestedQueryAst(typedObj["on"]) as boolean ||
            isStringValueExpr(typedObj["on"]) as boolean ||
            isNumberValueExpr(typedObj["on"]) as boolean ||
            isBoolValueExpr(typedObj["on"]) as boolean ||
            isNullValueExpr(typedObj["on"]) as boolean ||
            isColumnRefItem(typedObj["on"]) as boolean ||
            isVar(typedObj["on"]) as boolean ||
            isFunction(typedObj["on"]) as boolean ||
            isCase(typedObj["on"]) as boolean ||
            isAggrFunc(typedObj["on"]) as boolean ||
            isBinary(typedObj["on"]) as boolean ||
            isUnary(typedObj["on"]) as boolean ||
            isCast(typedObj["on"]) as boolean ||
            isExtractFunc(typedObj["on"]) as boolean ||
            isAssign(typedObj["on"]) as boolean ||
            isFulltextSearch(typedObj["on"]) as boolean ||
            isParamMarker(typedObj["on"]) as boolean) &&
        (typeof typedObj["using"] === "undefined" ||
            Array.isArray(typedObj["using"]) &&
            typedObj["using"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "default" ||
                    e["type"] === "backticks_quote_string" ||
                    e["type"] === "single_quote_string" ||
                    e["type"] === "double_quote_string") &&
                typeof e["value"] === "string"
            ))
    )
}

export function isDual(obj: unknown): obj is Dual {
    const typedObj = obj as Dual
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "dual" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isFrom(obj: unknown): obj is From {
    const typedObj = obj as From
    return (
        (isBaseFrom(typedObj) as boolean ||
            isJoin(typedObj) as boolean ||
            isTableExpr(typedObj) as boolean ||
            isJoinGroup(typedObj) as boolean ||
            isOdbcOuterJoinGroup(typedObj) as boolean ||
            isDual(typedObj) as boolean)
    )
}

export function isLimitValue(obj: unknown): obj is LimitValue {
    const typedObj = obj as LimitValue
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["type"] === "number" &&
            typeof typedObj["value"] === "number" &&
            (typeof typedObj["loc"] === "undefined" ||
                isLocationRange(typedObj["loc"]) as boolean) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "bigint" &&
            typeof typedObj["value"] === "string" &&
            (typeof typedObj["loc"] === "undefined" ||
                isLocationRange(typedObj["loc"]) as boolean) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "origin" &&
            typedObj["value"] === "?" &&
            (typeof typedObj["loc"] === "undefined" ||
                isLocationRange(typedObj["loc"]) as boolean))
    )
}

export function isLimit(obj: unknown): obj is Limit {
    const typedObj = obj as Limit
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["seperator"] === "" ||
            typedObj["seperator"] === "," ||
            typedObj["seperator"] === "offset") &&
        Array.isArray(typedObj["value"]) &&
        typedObj["value"].every((e: any) =>
            isLimitValue(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isOrderBy(obj: unknown): obj is OrderBy {
    const typedObj = obj as OrderBy
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === null ||
            typedObj["type"] === "ASC" ||
            typedObj["type"] === "DESC") &&
        isIntervalExprValue(typedObj["expr"]) as boolean &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isLikeEscape(obj: unknown): obj is LikeEscape {
    const typedObj = obj as LikeEscape
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "ESCAPE" &&
        (isStringValue(typedObj["value"]) as boolean ||
            (typedObj["value"] !== null &&
                typeof typedObj["value"] === "object" ||
                typeof typedObj["value"] === "function") &&
            typedObj["value"]["type"] === "null" &&
            typedObj["value"]["value"] === null)
    )
}

export function isValueExprCommon(obj: unknown): obj is ValueExprCommon {
    const typedObj = obj as ValueExprCommon
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typeof typedObj["suffix"] === "string" ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            (typeof typedObj["suffix"]["collate"] === "undefined" ||
                isCollateExpr(typedObj["suffix"]["collate"]) as boolean)) &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean)
    )
}

export function isStringValueExpr(obj: unknown): obj is StringValueExpr {
    const typedObj = obj as StringValueExpr
    return (
        isValueExprCommon(typedObj) as boolean &&
        (typedObj["type"] === "bigint" ||
            typedObj["type"] === "default" ||
            typedObj["type"] === "single_quote_string" ||
            typedObj["type"] === "double_quote_string" ||
            typedObj["type"] === "origin" ||
            typedObj["type"] === "hex_string" ||
            typedObj["type"] === "full_hex_string" ||
            typedObj["type"] === "bit_string" ||
            typedObj["type"] === "natural_string" ||
            typedObj["type"] === "date" ||
            typedObj["type"] === "time" ||
            typedObj["type"] === "timestamp" ||
            typedObj["type"] === "star") &&
        typeof typedObj["value"] === "string"
    )
}

export function isNumberValueExpr(obj: unknown): obj is NumberValueExpr {
    const typedObj = obj as NumberValueExpr
    return (
        isValueExprCommon(typedObj) as boolean &&
        typedObj["type"] === "number" &&
        (typeof typedObj["value"] === "string" ||
            typeof typedObj["value"] === "number")
    )
}

export function isBoolValueExpr(obj: unknown): obj is BoolValueExpr {
    const typedObj = obj as BoolValueExpr
    return (
        isValueExprCommon(typedObj) as boolean &&
        typedObj["type"] === "bool" &&
        typeof typedObj["value"] === "boolean"
    )
}

export function isNullValueExpr(obj: unknown): obj is NullValueExpr {
    const typedObj = obj as NullValueExpr
    return (
        isValueExprCommon(typedObj) as boolean &&
        typedObj["type"] === "null" &&
        typedObj["value"] === null
    )
}

export function isValueExpr(obj: unknown): obj is ValueExpr {
    const typedObj = obj as ValueExpr
    return (
        (isStringValueExpr(typedObj) as boolean ||
            isNumberValueExpr(typedObj) as boolean ||
            isBoolValueExpr(typedObj) as boolean ||
            isNullValueExpr(typedObj) as boolean)
    )
}

export function isStringValue(obj: unknown): obj is StringValue {
    const typedObj = obj as StringValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "single_quote_string" ||
            typedObj["type"] === "double_quote_string") &&
        typeof typedObj["value"] === "string"
    )
}

export function isOriginValue(obj: unknown): obj is OriginValue {
    const typedObj = obj as OriginValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "origin" &&
        typeof typedObj["value"] === "string"
    )
}

export function isDefaultValue(obj: unknown): obj is DefaultValue {
    const typedObj = obj as DefaultValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "default" &&
        typeof typedObj["value"] === "string"
    )
}

export function isQuotedName(obj: unknown): obj is QuotedName {
    const typedObj = obj as QuotedName
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "backticks_quote_string" &&
        typeof typedObj["value"] === "string"
    )
}

export function isNamePart(obj: unknown): obj is NamePart {
    const typedObj = obj as NamePart
    return (
        (isDefaultValue(typedObj) as boolean ||
            isQuotedName(typedObj) as boolean)
    )
}

export function isNumberValue(obj: unknown): obj is NumberValue {
    const typedObj = obj as NumberValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "number" &&
        typeof typedObj["value"] === "number"
    )
}

export function isIntervalExprValue(obj: unknown): obj is IntervalExprValue {
    const typedObj = obj as IntervalExprValue
    return (
        (isNestedQueryAst(typedObj) as boolean ||
            isStringValueExpr(typedObj) as boolean ||
            isNumberValueExpr(typedObj) as boolean ||
            isBoolValueExpr(typedObj) as boolean ||
            isNullValueExpr(typedObj) as boolean ||
            isColumnRefItem(typedObj) as boolean ||
            isVar(typedObj) as boolean ||
            isFunction(typedObj) as boolean ||
            isCase(typedObj) as boolean ||
            isAggrFunc(typedObj) as boolean ||
            isBinary(typedObj) as boolean ||
            isUnary(typedObj) as boolean ||
            isCast(typedObj) as boolean ||
            isExtractFunc(typedObj) as boolean ||
            isAssign(typedObj) as boolean ||
            isFulltextSearch(typedObj) as boolean ||
            isParamMarker(typedObj) as boolean)
    )
}

export function isSeparatorValue(obj: unknown): obj is SeparatorValue {
    const typedObj = obj as SeparatorValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "single_quote_string" ||
            typedObj["type"] === "double_quote_string") &&
        typeof typedObj["value"] === "string"
    )
}

export function isSortDirection(obj: unknown): obj is SortDirection {
    const typedObj = obj as SortDirection
    return (
        (typedObj === "ASC" ||
            typedObj === "DESC" ||
            typedObj === "asc" ||
            typedObj === "desc")
    )
}

export function isColumnRefItem(obj: unknown): obj is ColumnRefItem {
    const typedObj = obj as ColumnRefItem
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "column_ref" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        (typeof typedObj["db"] === "undefined" ||
            typedObj["db"] === null ||
            typeof typedObj["db"] === "string" ||
            isQuotedName(typedObj["db"]) as boolean) &&
        (typeof typedObj["table"] === "undefined" ||
            typedObj["table"] === null ||
            typeof typedObj["table"] === "string" ||
            isQuotedName(typedObj["table"]) as boolean) &&
        typeof typedObj["column"] === "string" &&
        (typeof typedObj["options"] === "undefined" ||
            isExprList(typedObj["options"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["order_by"] === "undefined" ||
            typedObj["order_by"] === null ||
            typedObj["order_by"] === "ASC" ||
            typedObj["order_by"] === "DESC" ||
            typedObj["order_by"] === "asc" ||
            typedObj["order_by"] === "desc") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typeof typedObj["suffix"] === "string") &&
        (typeof typedObj["quoted_star"] === "undefined" ||
            typedObj["quoted_star"] === true)
    )
}

export function isColumnRef(obj: unknown): obj is ColumnRef {
    const typedObj = obj as ColumnRef
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "column_ref" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        (typeof typedObj["db"] === "undefined" ||
            typedObj["db"] === null ||
            typeof typedObj["db"] === "string" ||
            isQuotedName(typedObj["db"]) as boolean) &&
        (typeof typedObj["table"] === "undefined" ||
            typedObj["table"] === null ||
            typeof typedObj["table"] === "string" ||
            isQuotedName(typedObj["table"]) as boolean) &&
        typeof typedObj["column"] === "string" &&
        (typeof typedObj["options"] === "undefined" ||
            isExprList(typedObj["options"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["order_by"] === "undefined" ||
            typedObj["order_by"] === null ||
            typedObj["order_by"] === "ASC" ||
            typedObj["order_by"] === "DESC" ||
            typedObj["order_by"] === "asc" ||
            typedObj["order_by"] === "desc") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typeof typedObj["suffix"] === "string") &&
        (typeof typedObj["quoted_star"] === "undefined" ||
            typedObj["quoted_star"] === true)
    )
}

export function isIndexKeyPart(obj: unknown): obj is IndexKeyPart {
    const typedObj = obj as IndexKeyPart
    return (
        (isColumnRefItem(typedObj) as boolean ||
            isNestedQueryAst(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isStringValueExpr(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isNumberValueExpr(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isBoolValueExpr(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isNullValueExpr(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isColumnRefItem(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isVar(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isFunction(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isCase(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isAggrFunc(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isBinary(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isUnary(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isCast(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isExtractFunc(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isAssign(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isFulltextSearch(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc") ||
            isParamMarker(typedObj) as boolean &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typeof typedObj["order_by"] === "undefined" ||
                typedObj["order_by"] === null ||
                typedObj["order_by"] === "ASC" ||
                typedObj["order_by"] === "DESC" ||
                typedObj["order_by"] === "asc" ||
                typedObj["order_by"] === "desc"))
    )
}

export function isSetList(obj: unknown): obj is SetList {
    const typedObj = obj as SetList
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["column"] === "string" &&
        isIntervalExprValue(typedObj["value"]) as boolean &&
        (typedObj["table"] === null ||
            typeof typedObj["table"] === "string") &&
        (typeof typedObj["db"] === "undefined" ||
            typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isInsertReplaceValue(obj: unknown): obj is InsertReplaceValue {
    const typedObj = obj as InsertReplaceValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "expr_list" &&
        Array.isArray(typedObj["value"]) &&
        typedObj["value"].every((e: any) =>
            isIntervalExprValue(e) as boolean
        ) &&
        (typedObj["prefix"] === null ||
            typeof typedObj["prefix"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isStar(obj: unknown): obj is Star {
    const typedObj = obj as Star
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "star" &&
        (typedObj["value"] === "" ||
            typedObj["value"] === "*") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCase(obj: unknown): obj is Case {
    const typedObj = obj as Case
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "case" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        (typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean) &&
        Array.isArray(typedObj["args"]) &&
        typedObj["args"].every((e: any) =>
        ((e !== null &&
            typeof e === "object" ||
            typeof e === "function") &&
            (isNestedQueryAst(e["cond"]) as boolean ||
                isStringValueExpr(e["cond"]) as boolean ||
                isNumberValueExpr(e["cond"]) as boolean ||
                isBoolValueExpr(e["cond"]) as boolean ||
                isNullValueExpr(e["cond"]) as boolean ||
                isColumnRefItem(e["cond"]) as boolean ||
                isVar(e["cond"]) as boolean ||
                isFunction(e["cond"]) as boolean ||
                isCase(e["cond"]) as boolean ||
                isAggrFunc(e["cond"]) as boolean ||
                isBinary(e["cond"]) as boolean ||
                isUnary(e["cond"]) as boolean ||
                isCast(e["cond"]) as boolean ||
                isExtractFunc(e["cond"]) as boolean ||
                isAssign(e["cond"]) as boolean ||
                isFulltextSearch(e["cond"]) as boolean ||
                isParamMarker(e["cond"]) as boolean ||
                isExprList(e["cond"]) as boolean) &&
            isIntervalExprValue(e["result"]) as boolean &&
            e["type"] === "when" ||
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            isIntervalExprValue(e["result"]) as boolean &&
            e["type"] === "else")
        ) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean)
    )
}

export function isCastTarget(obj: unknown): obj is CastTarget {
    const typedObj = obj as CastTarget
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typeof typedObj["dataType"] === "string" &&
            typeof typedObj["length"] === "undefined" &&
            typeof typedObj["scale"] === "undefined" &&
            typeof typedObj["parentheses"] === "undefined" &&
            Array.isArray(typedObj["suffix"]) &&
            typedObj["suffix"].every((e: any) =>
                isCastCharsetSuffix(e) as boolean
            ) &&
            (typeof typedObj["array_suffix"] === "undefined" ||
                typedObj["array_suffix"] === true) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["dataType"] === "CHAR" ||
                typedObj["dataType"] === "NCHAR" ||
                typedObj["dataType"] === "BINARY" ||
                typedObj["dataType"] === "FLOAT" ||
                typedObj["dataType"] === "REAL" ||
                typedObj["dataType"] === "DOUBLE" ||
                typedObj["dataType"] === "DECIMAL" ||
                typedObj["dataType"] === "DEC" ||
                typedObj["dataType"] === "DATE" ||
                typedObj["dataType"] === "TIME" ||
                typedObj["dataType"] === "DATETIME" ||
                typedObj["dataType"] === "YEAR" ||
                typedObj["dataType"] === "JSON" ||
                typedObj["dataType"] === "POINT" ||
                typedObj["dataType"] === "LINESTRING" ||
                typedObj["dataType"] === "POLYGON" ||
                typedObj["dataType"] === "MULTIPOINT" ||
                typedObj["dataType"] === "MULTILINESTRING" ||
                typedObj["dataType"] === "MULTIPOLYGON" ||
                typedObj["dataType"] === "GEOMETRYCOLLECTION" ||
                typedObj["dataType"] === "FLOAT4" ||
                typedObj["dataType"] === "FLOAT8" ||
                typedObj["dataType"] === "SIGNED" ||
                typedObj["dataType"] === "UNSIGNED") &&
            (typeof typedObj["length"] === "undefined" ||
                typeof typedObj["length"] === "number") &&
            (typeof typedObj["scale"] === "undefined" ||
                typedObj["scale"] === null ||
                typeof typedObj["scale"] === "number") &&
            (typeof typedObj["parentheses"] === "undefined" ||
                typedObj["parentheses"] === true) &&
            (typeof typedObj["suffix"] === "undefined" ||
                typedObj["suffix"] === null ||
                Array.isArray(typedObj["suffix"]) &&
                typedObj["suffix"].every((e: any) =>
                    isCastCharsetSuffix(e) as boolean
                )) &&
            (typeof typedObj["array_suffix"] === "undefined" ||
                typedObj["array_suffix"] === true))
    )
}

export function isCastCharsetSuffix(obj: unknown): obj is CastCharsetSuffix {
    const typedObj = obj as CastCharsetSuffix
    return (
        (isStringValue(typedObj) as boolean ||
            isDefaultValue(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "origin" &&
            (typedObj["value"] === "BINARY" ||
                typedObj["value"] === "CHARACTER SET" ||
                typedObj["value"] === "CHARSET" ||
                typedObj["value"] === "ASCII" ||
                typedObj["value"] === "UNICODE"))
    )
}

export function isCast(obj: unknown): obj is Cast {
    const typedObj = obj as Cast
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "cast" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        typedObj["keyword"] === "cast" &&
        isIntervalExprValue(typedObj["expr"]) as boolean &&
        typedObj["symbol"] === "as" &&
        Array.isArray(typedObj["target"]) &&
        typedObj["target"].every((e: any) =>
            isCastTarget(e) as boolean
        ) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean)
    )
}

export function isAggrFunc(obj: unknown): obj is AggrFunc {
    const typedObj = obj as AggrFunc
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "aggr_func" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        typeof typedObj["name"] === "string" &&
        (typedObj["args"] !== null &&
            typeof typedObj["args"] === "object" ||
            typeof typedObj["args"] === "function") &&
        (isNestedQueryAst(typedObj["args"]["expr"]) as boolean ||
            isStringValueExpr(typedObj["args"]["expr"]) as boolean ||
            isNumberValueExpr(typedObj["args"]["expr"]) as boolean ||
            isBoolValueExpr(typedObj["args"]["expr"]) as boolean ||
            isNullValueExpr(typedObj["args"]["expr"]) as boolean ||
            isColumnRefItem(typedObj["args"]["expr"]) as boolean ||
            isVar(typedObj["args"]["expr"]) as boolean ||
            isFunction(typedObj["args"]["expr"]) as boolean ||
            isCase(typedObj["args"]["expr"]) as boolean ||
            isAggrFunc(typedObj["args"]["expr"]) as boolean ||
            isBinary(typedObj["args"]["expr"]) as boolean ||
            isUnary(typedObj["args"]["expr"]) as boolean ||
            isCast(typedObj["args"]["expr"]) as boolean ||
            isExtractFunc(typedObj["args"]["expr"]) as boolean ||
            isAssign(typedObj["args"]["expr"]) as boolean ||
            isFulltextSearch(typedObj["args"]["expr"]) as boolean ||
            isParamMarker(typedObj["args"]["expr"]) as boolean ||
            isStar(typedObj["args"]["expr"]) as boolean ||
            isExprList(typedObj["args"]["expr"]) as boolean) &&
        (typeof typedObj["args"]["distinct"] === "undefined" ||
            typedObj["args"]["distinct"] === null ||
            typedObj["args"]["distinct"] === "DISTINCT") &&
        (typeof typedObj["args"]["orderby"] === "undefined" ||
            typedObj["args"]["orderby"] === null ||
            Array.isArray(typedObj["args"]["orderby"]) &&
            typedObj["args"]["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typeof typedObj["args"]["parentheses"] === "undefined" ||
            typedObj["args"]["parentheses"] === false ||
            typedObj["args"]["parentheses"] === true) &&
        (typeof typedObj["args"]["separator"] === "undefined" ||
            typedObj["args"]["separator"] === null ||
            typeof typedObj["args"]["separator"] === "string" ||
            (typedObj["args"]["separator"] !== null &&
                typeof typedObj["args"]["separator"] === "object" ||
                typeof typedObj["args"]["separator"] === "function") &&
            typeof typedObj["args"]["separator"]["keyword"] === "string" &&
            isSeparatorValue(typedObj["args"]["separator"]["value"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typedObj["over"] === null ||
            (typedObj["over"] !== null &&
                typeof typedObj["over"] === "object" ||
                typeof typedObj["over"] === "function") &&
            typedObj["over"]["type"] === "window" &&
            isAsWindowSpec(typedObj["over"]["as_window_specification"]) as boolean)
    )
}

export function isFunctionNameValue(obj: unknown): obj is FunctionNameValue {
    const typedObj = obj as FunctionNameValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "default" ||
            typedObj["type"] === "backticks_quote_string" ||
            typedObj["type"] === "origin") &&
        typeof typedObj["value"] === "string"
    )
}

export function isFunctionName(obj: unknown): obj is FunctionName {
    const typedObj = obj as FunctionName
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["schema"] === "undefined" ||
            (typedObj["schema"] !== null &&
                typeof typedObj["schema"] === "object" ||
                typeof typedObj["schema"] === "function") &&
            typeof typedObj["schema"]["value"] === "string" &&
            typeof typedObj["schema"]["type"] === "string") &&
        Array.isArray(typedObj["name"]) &&
        typedObj["name"].every((e: any) =>
            isFunctionNameValue(e) as boolean
        )
    )
}

export function isFunction(obj: unknown): obj is Function {
    const typedObj = obj as Function
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "function" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        isFunctionName(typedObj["name"]) as boolean &&
        (typeof typedObj["args"] === "undefined" ||
            typedObj["args"] === null ||
            isExprList(typedObj["args"]) as boolean ||
            isDateIntervalArgs(typedObj["args"]) as boolean) &&
        (typeof typedObj["over"] === "undefined" ||
            typedObj["over"] === null ||
            (typedObj["over"] !== null &&
                typeof typedObj["over"] === "object" ||
                typeof typedObj["over"] === "function") &&
            typedObj["over"]["type"] === "window" &&
            isAsWindowSpec(typedObj["over"]["as_window_specification"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["separator"] === "undefined" ||
            typeof typedObj["separator"] === "string" ||
            Array.isArray(typedObj["separator"]) &&
            typedObj["separator"].every((e: any) =>
                isOriginValue(e) as boolean
            )) &&
        (typeof typedObj["returning"] === "undefined" ||
            typedObj["returning"] === null ||
            isConvertDataType(typedObj["returning"]) as boolean) &&
        (typeof typedObj["on_empty"] === "undefined" ||
            typedObj["on_empty"] === null ||
            isJsonOnClause(typedObj["on_empty"]) as boolean) &&
        (typeof typedObj["on_error"] === "undefined" ||
            typedObj["on_error"] === null ||
            isJsonOnClause(typedObj["on_error"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isJsonOnClause(obj: unknown): obj is JsonOnClause {
    const typedObj = obj as JsonOnClause
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "on empty" ||
            typedObj["type"] === "on error") &&
        (typedObj["behavior"] === "ERROR" ||
            typedObj["behavior"] === "NULL" ||
            typedObj["behavior"] === "DEFAULT") &&
        (typedObj["value"] === null ||
            isNestedQueryAst(typedObj["value"]) as boolean ||
            isStringValueExpr(typedObj["value"]) as boolean ||
            isNumberValueExpr(typedObj["value"]) as boolean ||
            isBoolValueExpr(typedObj["value"]) as boolean ||
            isNullValueExpr(typedObj["value"]) as boolean ||
            isColumnRefItem(typedObj["value"]) as boolean ||
            isVar(typedObj["value"]) as boolean ||
            isFunction(typedObj["value"]) as boolean ||
            isCase(typedObj["value"]) as boolean ||
            isAggrFunc(typedObj["value"]) as boolean ||
            isBinary(typedObj["value"]) as boolean ||
            isUnary(typedObj["value"]) as boolean ||
            isCast(typedObj["value"]) as boolean ||
            isExtractFunc(typedObj["value"]) as boolean ||
            isAssign(typedObj["value"]) as boolean ||
            isFulltextSearch(typedObj["value"]) as boolean ||
            isParamMarker(typedObj["value"]) as boolean)
    )
}

export function isJsonTable(obj: unknown): obj is JsonTable {
    const typedObj = obj as JsonTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "json_table" &&
        isIntervalExprValue(typedObj["json"]) as boolean &&
        isStringValue(typedObj["path"]) as boolean &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isJsonTableColumn(e) as boolean
        ) &&
        typeof typedObj["parentheses"] === "undefined"
    )
}

export function isJsonTableColumn(obj: unknown): obj is JsonTableColumn {
    const typedObj = obj as JsonTableColumn
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["type"] === "ordinality" &&
            typeof typedObj["name"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "nested" &&
            isStringValue(typedObj["path"]) as boolean &&
            Array.isArray(typedObj["columns"]) &&
            typedObj["columns"].every((e: any) =>
                isJsonTableColumn(e) as boolean
            ) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "column" &&
            typeof typedObj["name"] === "string" &&
            isDataType(typedObj["datatype"]) as boolean &&
            typeof typedObj["exists"] === "boolean" &&
            isStringValue(typedObj["path"]) as boolean &&
            (typedObj["on_empty"] === null ||
                isJsonOnClause(typedObj["on_empty"]) as boolean) &&
            (typedObj["on_error"] === null ||
                isJsonOnClause(typedObj["on_error"]) as boolean))
    )
}

export function isFulltextSearch(obj: unknown): obj is FulltextSearch {
    const typedObj = obj as FulltextSearch
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "fulltext_search" &&
        typedObj["match"] === "match" &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        typedObj["against"] === "against" &&
        isIntervalExprValue(typedObj["expr"]) as boolean &&
        (typedObj["mode"] === null ||
            (typedObj["mode"] !== null &&
                typeof typedObj["mode"] === "object" ||
                typeof typedObj["mode"] === "function") &&
            typedObj["mode"]["type"] === "origin" &&
            typeof typedObj["mode"]["value"] === "string") &&
        (typeof typedObj["as"] === "undefined" ||
            typedObj["as"] === null ||
            typeof typedObj["as"] === "string")
    )
}

export function isColumn(obj: unknown): obj is Column {
    const typedObj = obj as Column
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isStar(typedObj["expr"]) as boolean) &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["type"] === "undefined" ||
            typeof typedObj["type"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isInterval(obj: unknown): obj is Interval {
    const typedObj = obj as Interval
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "interval" &&
        typeof typedObj["unit"] === "string" &&
        isIntervalExprValue(typedObj["expr"]) as boolean &&
        (typeof typedObj["collate"] === "undefined" ||
            typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["suffix"] === "undefined" ||
            isOriginValue(typedObj["suffix"]) as boolean)
    )
}

export function isVar(obj: unknown): obj is Var {
    const typedObj = obj as Var
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "var" &&
        typeof typedObj["name"] === "string" &&
        Array.isArray(typedObj["members"]) &&
        typedObj["members"].every((e: any) =>
            typeof e === "string"
        ) &&
        (typedObj["prefix"] === null ||
            typedObj["prefix"] === "@" ||
            typedObj["prefix"] === "@@") &&
        (typeof typedObj["quoted"] === "undefined" ||
            typedObj["quoted"] === null ||
            typedObj["quoted"] === "`" ||
            typedObj["quoted"] === "'" ||
            typedObj["quoted"] === "\"") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean)
    )
}

export function isAssign(obj: unknown): obj is Assign {
    const typedObj = obj as Assign
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "assign" &&
        isVar(typedObj["left"]) as boolean &&
        typedObj["symbol"] === ":=" &&
        isIntervalExprValue(typedObj["right"]) as boolean &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isBinary(obj: unknown): obj is Binary {
    const typedObj = obj as Binary
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "binary_expr" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        typeof typedObj["operator"] === "string" &&
        typeof typedObj["op"] === "undefined" &&
        (isNestedQueryAst(typedObj["left"]) as boolean ||
            isStringValueExpr(typedObj["left"]) as boolean ||
            isNumberValueExpr(typedObj["left"]) as boolean ||
            isBoolValueExpr(typedObj["left"]) as boolean ||
            isNullValueExpr(typedObj["left"]) as boolean ||
            isColumnRefItem(typedObj["left"]) as boolean ||
            isVar(typedObj["left"]) as boolean ||
            isFunction(typedObj["left"]) as boolean ||
            isCase(typedObj["left"]) as boolean ||
            isAggrFunc(typedObj["left"]) as boolean ||
            isBinary(typedObj["left"]) as boolean ||
            isUnary(typedObj["left"]) as boolean ||
            isCast(typedObj["left"]) as boolean ||
            isExtractFunc(typedObj["left"]) as boolean ||
            isAssign(typedObj["left"]) as boolean ||
            isFulltextSearch(typedObj["left"]) as boolean ||
            isParamMarker(typedObj["left"]) as boolean ||
            isInterval(typedObj["left"]) as boolean ||
            isExprList(typedObj["left"]) as boolean) &&
        (isNestedQueryAst(typedObj["right"]) as boolean ||
            isStringValueExpr(typedObj["right"]) as boolean ||
            isNumberValueExpr(typedObj["right"]) as boolean ||
            isBoolValueExpr(typedObj["right"]) as boolean ||
            isNullValueExpr(typedObj["right"]) as boolean ||
            isColumnRefItem(typedObj["right"]) as boolean ||
            isVar(typedObj["right"]) as boolean ||
            isFunction(typedObj["right"]) as boolean ||
            isCase(typedObj["right"]) as boolean ||
            isAggrFunc(typedObj["right"]) as boolean ||
            isBinary(typedObj["right"]) as boolean ||
            isUnary(typedObj["right"]) as boolean ||
            isCast(typedObj["right"]) as boolean ||
            isExtractFunc(typedObj["right"]) as boolean ||
            isAssign(typedObj["right"]) as boolean ||
            isFulltextSearch(typedObj["right"]) as boolean ||
            isParamMarker(typedObj["right"]) as boolean ||
            isInterval(typedObj["right"]) as boolean ||
            isExprList(typedObj["right"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === false ||
            typedObj["parentheses"] === true)
    )
}

export function isUnary(obj: unknown): obj is Unary {
    const typedObj = obj as Unary
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "unary_expr" &&
        (typeof typedObj["escape"] === "undefined" ||
            isLikeEscape(typedObj["escape"]) as boolean) &&
        typeof typedObj["operator"] === "string" &&
        (isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isInterval(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === false ||
            typedObj["parentheses"] === true)
    )
}

export function isExpr(obj: unknown): obj is Expr {
    const typedObj = obj as Expr
    return (
        (isBinary(typedObj) as boolean ||
            isUnary(typedObj) as boolean)
    )
}

export function isExtractFunc(obj: unknown): obj is ExtractFunc {
    const typedObj = obj as ExtractFunc
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "extract" &&
        (typedObj["args"] !== null &&
            typeof typedObj["args"] === "object" ||
            typeof typedObj["args"] === "function") &&
        typeof typedObj["args"]["field"] === "string" &&
        isIntervalExprValue(typedObj["args"]["source"]) as boolean &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isParamMarker(obj: unknown): obj is ParamMarker {
    const typedObj = obj as ParamMarker
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "origin" &&
        typedObj["value"] === "?" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isExpressionValue(obj: unknown): obj is ExpressionValue {
    const typedObj = obj as ExpressionValue
    return (
        (isNestedQueryAst(typedObj) as boolean ||
            isStringValueExpr(typedObj) as boolean ||
            isNumberValueExpr(typedObj) as boolean ||
            isBoolValueExpr(typedObj) as boolean ||
            isNullValueExpr(typedObj) as boolean ||
            isColumnRefItem(typedObj) as boolean ||
            isVar(typedObj) as boolean ||
            isFunction(typedObj) as boolean ||
            isCase(typedObj) as boolean ||
            isAggrFunc(typedObj) as boolean ||
            isBinary(typedObj) as boolean ||
            isUnary(typedObj) as boolean ||
            isCast(typedObj) as boolean ||
            isExtractFunc(typedObj) as boolean ||
            isAssign(typedObj) as boolean ||
            isFulltextSearch(typedObj) as boolean ||
            isParamMarker(typedObj) as boolean)
    )
}

export function isPredicateExpr(obj: unknown): obj is PredicateExpr {
    const typedObj = obj as PredicateExpr
    return (
        (isNestedQueryAst(typedObj) as boolean ||
            isStringValueExpr(typedObj) as boolean ||
            isNumberValueExpr(typedObj) as boolean ||
            isBoolValueExpr(typedObj) as boolean ||
            isNullValueExpr(typedObj) as boolean ||
            isColumnRefItem(typedObj) as boolean ||
            isVar(typedObj) as boolean ||
            isFunction(typedObj) as boolean ||
            isCase(typedObj) as boolean ||
            isAggrFunc(typedObj) as boolean ||
            isBinary(typedObj) as boolean ||
            isUnary(typedObj) as boolean ||
            isCast(typedObj) as boolean ||
            isExtractFunc(typedObj) as boolean ||
            isAssign(typedObj) as boolean ||
            isFulltextSearch(typedObj) as boolean ||
            isParamMarker(typedObj) as boolean)
    )
}

export function isExprList(obj: unknown): obj is ExprList {
    const typedObj = obj as ExprList
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "expr_list" &&
        (typedObj["value"] === null ||
            Array.isArray(typedObj["value"]) &&
            typedObj["value"].every((e: any) =>
            (isNestedQueryAst(e) as boolean ||
                isValues(e) as boolean ||
                isStringValueExpr(e) as boolean ||
                isNumberValueExpr(e) as boolean ||
                isBoolValueExpr(e) as boolean ||
                isNullValueExpr(e) as boolean ||
                isColumnRefItem(e) as boolean ||
                isVar(e) as boolean ||
                isFunction(e) as boolean ||
                isCase(e) as boolean ||
                isAggrFunc(e) as boolean ||
                isBinary(e) as boolean ||
                isUnary(e) as boolean ||
                isCast(e) as boolean ||
                isExtractFunc(e) as boolean ||
                isAssign(e) as boolean ||
                isFulltextSearch(e) as boolean ||
                isParamMarker(e) as boolean ||
                isInterval(e) as boolean ||
                isExprList(e) as boolean ||
                isConvertDataType(e) as boolean)
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === false ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["separator"] === "undefined" ||
            typeof typedObj["separator"] === "string")
    )
}

export function isDateIntervalArgs(obj: unknown): obj is DateIntervalArgs {
    const typedObj = obj as DateIntervalArgs
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "expr_list" &&
        Array.isArray(typedObj["value"]) &&
        isIntervalExprValue(typedObj["value"][0]) as boolean &&
        isInterval(typedObj["value"][1]) as boolean &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isPartitionBy(obj: unknown): obj is PartitionBy {
    const typedObj = obj as PartitionBy
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isColumn(e) as boolean
        )
    )
}

export function isWindowSpec(obj: unknown): obj is WindowSpec {
    const typedObj = obj as WindowSpec
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["name"] === null ||
            typeof typedObj["name"] === "string") &&
        (typedObj["partitionby"] === null ||
            isPartitionBy(typedObj["partitionby"]) as boolean) &&
        (typedObj["orderby"] === null ||
            Array.isArray(typedObj["orderby"]) &&
            typedObj["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typedObj["window_frame_clause"] === null ||
            isBinary(typedObj["window_frame_clause"]) as boolean ||
            isWindowFrameBetween(typedObj["window_frame_clause"]) as boolean ||
            (typedObj["window_frame_clause"] !== null &&
                typeof typedObj["window_frame_clause"] === "object" ||
                typeof typedObj["window_frame_clause"] === "function") &&
            (typedObj["window_frame_clause"]["type"] === "rows" ||
                typedObj["window_frame_clause"]["type"] === "range") &&
            isWindowFrameBound(typedObj["window_frame_clause"]["expr"]) as boolean)
    )
}

export function isWindowFrameBound(obj: unknown): obj is WindowFrameBound {
    const typedObj = obj as WindowFrameBound
    return (
        (isOriginValue(typedObj) as boolean ||
            isInterval(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "number" &&
            typeof typedObj["value"] === "string")
    )
}

export function isWindowFrameBetween(obj: unknown): obj is WindowFrameBetween {
    const typedObj = obj as WindowFrameBetween
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "binary_expr" &&
        typedObj["operator"] === "BETWEEN" &&
        isOriginValue(typedObj["left"]) as boolean &&
        (typedObj["right"] !== null &&
            typeof typedObj["right"] === "object" ||
            typeof typedObj["right"] === "function") &&
        typedObj["right"]["type"] === "expr_list" &&
        Array.isArray(typedObj["right"]["value"]) &&
        typedObj["right"]["value"].every((e: any) =>
            isWindowFrameBound(e) as boolean
        ) &&
        (typeof typedObj["right"]["loc"] === "undefined" ||
            isLocationRange(typedObj["right"]["loc"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isWindowFrameClause(obj: unknown): obj is WindowFrameClause {
    const typedObj = obj as WindowFrameClause
    return (
        (isBinary(typedObj) as boolean ||
            isWindowFrameBetween(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["type"] === "rows" ||
                typedObj["type"] === "range") &&
            isWindowFrameBound(typedObj["expr"]) as boolean)
    )
}

export function isAsWindowSpec(obj: unknown): obj is AsWindowSpec {
    const typedObj = obj as AsWindowSpec
    return (
        (typeof typedObj === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            isWindowSpec(typedObj["window_specification"]) as boolean &&
            typeof typedObj["parentheses"] === "boolean")
    )
}

export function isNamedWindowExpr(obj: unknown): obj is NamedWindowExpr {
    const typedObj = obj as NamedWindowExpr
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["name"] === "string" &&
        isAsWindowSpec(typedObj["as_window_specification"]) as boolean
    )
}

export function isWindowExpr(obj: unknown): obj is WindowExpr {
    const typedObj = obj as WindowExpr
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["keyword"] === "window" &&
        typedObj["type"] === "window" &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isNamedWindowExpr(e) as boolean
        )
    )
}

export function isOptimizerHintTable(obj: unknown): obj is OptimizerHintTable {
    const typedObj = obj as OptimizerHintTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["table"] === "string" &&
        (typeof typedObj["queryBlock"] === "undefined" ||
            typeof typedObj["queryBlock"] === "string")
    )
}

export function isOptimizerHintValue(obj: unknown): obj is OptimizerHintValue {
    const typedObj = obj as OptimizerHintValue
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["type"] === "number" &&
            typeof typedObj["value"] === "number" &&
            (typeof typedObj["scale"] === "undefined" ||
                typedObj["scale"] === "K" ||
                typedObj["scale"] === "M" ||
                typedObj["scale"] === "G") ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "large_number" &&
            typeof typedObj["value"] === "string" &&
            (typeof typedObj["scale"] === "undefined" ||
                typedObj["scale"] === "K" ||
                typedObj["scale"] === "M" ||
                typedObj["scale"] === "G") ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "decimal" &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "string" &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "identifier" &&
            typeof typedObj["value"] === "string")
    )
}

export function isOptimizerHint(obj: unknown): obj is OptimizerHint {
    const typedObj = obj as OptimizerHint
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            (typedObj["name"] === "JOIN_PREFIX" ||
                typedObj["name"] === "JOIN_ORDER" ||
                typedObj["name"] === "JOIN_SUFFIX" ||
                typedObj["name"] === "BKA" ||
                typedObj["name"] === "NO_BKA" ||
                typedObj["name"] === "BNL" ||
                typedObj["name"] === "NO_BNL" ||
                typedObj["name"] === "HASH_JOIN" ||
                typedObj["name"] === "NO_HASH_JOIN" ||
                typedObj["name"] === "MERGE" ||
                typedObj["name"] === "NO_MERGE" ||
                typedObj["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                typedObj["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
            (typeof typedObj["queryBlock"] === "undefined" ||
                typeof typedObj["queryBlock"] === "string") &&
            Array.isArray(typedObj["tables"]) &&
            typedObj["tables"].every((e: any) =>
                isOptimizerHintTable(e) as boolean
            ) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["name"] === "INDEX" ||
                typedObj["name"] === "NO_INDEX" ||
                typedObj["name"] === "INDEX_MERGE" ||
                typedObj["name"] === "NO_INDEX_MERGE" ||
                typedObj["name"] === "MRR" ||
                typedObj["name"] === "NO_MRR" ||
                typedObj["name"] === "SKIP_SCAN" ||
                typedObj["name"] === "NO_SKIP_SCAN" ||
                typedObj["name"] === "JOIN_INDEX" ||
                typedObj["name"] === "NO_JOIN_INDEX" ||
                typedObj["name"] === "GROUP_INDEX" ||
                typedObj["name"] === "NO_GROUP_INDEX" ||
                typedObj["name"] === "ORDER_INDEX" ||
                typedObj["name"] === "NO_ORDER_INDEX" ||
                typedObj["name"] === "NO_ICP" ||
                typedObj["name"] === "NO_RANGE_OPTIMIZATION") &&
            (typeof typedObj["queryBlock"] === "undefined" ||
                typeof typedObj["queryBlock"] === "string") &&
            isOptimizerHintTable(typedObj["table"]) as boolean &&
            Array.isArray(typedObj["indexes"]) &&
            typedObj["indexes"].every((e: any) =>
                typeof e === "string"
            ) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "JOIN_FIXED_ORDER" &&
            (typeof typedObj["queryBlock"] === "undefined" ||
                typeof typedObj["queryBlock"] === "string") ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["name"] === "SEMIJOIN" ||
                typedObj["name"] === "NO_SEMIJOIN") &&
            (typeof typedObj["queryBlock"] === "undefined" ||
                typeof typedObj["queryBlock"] === "string") &&
            Array.isArray(typedObj["strategies"]) &&
            typedObj["strategies"].every((e: any) =>
            (e === "FIRSTMATCH" ||
                e === "LOOSESCAN" ||
                e === "MATERIALIZATION" ||
                e === "DUPSWEEDOUT")
            ) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "SUBQUERY" &&
            (typeof typedObj["queryBlock"] === "undefined" ||
                typeof typedObj["queryBlock"] === "string") &&
            (typedObj["strategy"] === "MATERIALIZATION" ||
                typedObj["strategy"] === "INTOEXISTS") ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "QB_NAME" &&
            typeof typedObj["queryBlock"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "RESOURCE_GROUP" &&
            typeof typedObj["group"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "MAX_EXECUTION_TIME" &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["name"] === "SET_VAR" &&
            typeof typedObj["variable"] === "string" &&
            isOptimizerHintValue(typedObj["value"]) as boolean)
    )
}

export function isOptimizerGenericHint(obj: unknown): obj is OptimizerGenericHint {
    const typedObj = obj as OptimizerGenericHint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["name"] === "string" &&
        (typedObj["raw"] === null ||
            typeof typedObj["raw"] === "string")
    )
}

export function isSelect(obj: unknown): obj is Select {
    const typedObj = obj as Select
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "select" &&
        (typedObj["options"] === null ||
            Array.isArray(typedObj["options"]) &&
            typedObj["options"].every((e: any) =>
            (e === "STRAIGHT_JOIN" ||
                e === "SQL_CALC_FOUND_ROWS" ||
                e === "SQL_NO_CACHE" ||
                e === "SQL_SMALL_RESULT" ||
                e === "SQL_BIG_RESULT" ||
                e === "SQL_BUFFER_RESULT" ||
                e === "HIGH_PRIORITY")
            )) &&
        (typedObj["distinct"] === null ||
            typedObj["distinct"] === "DISTINCT" ||
            typedObj["distinct"] === "DISTINCTROW" ||
            typedObj["distinct"] === "ALL") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumn(e) as boolean
        ) &&
        (typedObj["into"] !== null &&
            typeof typedObj["into"] === "object" ||
            typeof typedObj["into"] === "function") &&
        (typeof typedObj["into"]["keyword"] === "undefined" ||
            typedObj["into"]["keyword"] === null ||
            typeof typedObj["into"]["keyword"] === "string") &&
        (typeof typedObj["into"]["type"] === "undefined" ||
            typeof typedObj["into"]["type"] === "string") &&
        (typeof typedObj["into"]["expr"] === "undefined" ||
            typeof typedObj["into"]["expr"] === "string" ||
            isStringValue(typedObj["into"]["expr"]) as boolean ||
            Array.isArray(typedObj["into"]["expr"]) &&
            typedObj["into"]["expr"].every((e: any) =>
                isVar(e) as boolean
            )) &&
        (typedObj["into"]["position"] === null ||
            typedObj["into"]["position"] === "column" ||
            typedObj["into"]["position"] === "from" ||
            typedObj["into"]["position"] === "end") &&
        (typedObj["from"] === null ||
            isTableExpr(typedObj["from"]) as boolean ||
            isLeftmostJoinGroup(typedObj["from"]) as boolean ||
            Array.isArray(typedObj["from"]) &&
            typedObj["from"].every((e: any) =>
                isFrom(e) as boolean
            )) &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        (typedObj["groupby"] === null ||
            (typedObj["groupby"] !== null &&
                typeof typedObj["groupby"] === "object" ||
                typeof typedObj["groupby"] === "function") &&
            (typedObj["groupby"]["columns"] === null ||
                Array.isArray(typedObj["groupby"]["columns"]) &&
                typedObj["groupby"]["columns"].every((e: any) =>
                    isIntervalExprValue(e) as boolean
                )) &&
            Array.isArray(typedObj["groupby"]["modifiers"]) &&
            typedObj["groupby"]["modifiers"].every((e: any) =>
            (e === null ||
                isOriginValue(e) as boolean)
            )) &&
        (typedObj["having"] === null ||
            isNestedQueryAst(typedObj["having"]) as boolean ||
            isStringValueExpr(typedObj["having"]) as boolean ||
            isNumberValueExpr(typedObj["having"]) as boolean ||
            isBoolValueExpr(typedObj["having"]) as boolean ||
            isNullValueExpr(typedObj["having"]) as boolean ||
            isColumnRefItem(typedObj["having"]) as boolean ||
            isVar(typedObj["having"]) as boolean ||
            isFunction(typedObj["having"]) as boolean ||
            isCase(typedObj["having"]) as boolean ||
            isAggrFunc(typedObj["having"]) as boolean ||
            isBinary(typedObj["having"]) as boolean ||
            isUnary(typedObj["having"]) as boolean ||
            isCast(typedObj["having"]) as boolean ||
            isExtractFunc(typedObj["having"]) as boolean ||
            isAssign(typedObj["having"]) as boolean ||
            isFulltextSearch(typedObj["having"]) as boolean ||
            isParamMarker(typedObj["having"]) as boolean) &&
        (typedObj["orderby"] === null ||
            Array.isArray(typedObj["orderby"]) &&
            typedObj["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typedObj["limit"] === null ||
            isLimit(typedObj["limit"]) as boolean) &&
        (typedObj["window"] === null ||
            isWindowExpr(typedObj["window"]) as boolean) &&
        (typeof typedObj["_orderby"] === "undefined" ||
            typedObj["_orderby"] === null ||
            Array.isArray(typedObj["_orderby"]) &&
            typedObj["_orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typeof typedObj["_limit"] === "undefined" ||
            typedObj["_limit"] === null ||
            isLimit(typedObj["_limit"]) as boolean) &&
        (typeof typedObj["_locking_read"] === "undefined" ||
            typedObj["_locking_read"] === null ||
            typeof typedObj["_locking_read"] === "string") &&
        (typeof typedObj["parentheses_symbol"] === "undefined" ||
            typedObj["parentheses_symbol"] === false ||
            typedObj["parentheses_symbol"] === true) &&
        (typeof typedObj["_parentheses"] === "undefined" ||
            typedObj["_parentheses"] === false ||
            typedObj["_parentheses"] === true) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean) &&
        (typeof typedObj["_next"] === "undefined" ||
            isSelect(typedObj["_next"]) as boolean) &&
        (typeof typedObj["set_op"] === "undefined" ||
            typeof typedObj["set_op"] === "string") &&
        (typedObj["collate"] === null ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typedObj["locking_read"] === null ||
            typeof typedObj["locking_read"] === "string")
    )
}

export function isInsert_Replace(obj: unknown): obj is Insert_Replace {
    const typedObj = obj as Insert_Replace
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "replace" ||
            typedObj["type"] === "insert") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        (isBaseFrom(typedObj["table"]) as boolean ||
            isJoin(typedObj["table"]) as boolean ||
            isTableExpr(typedObj["table"]) as boolean ||
            isJoinGroup(typedObj["table"]) as boolean ||
            isOdbcOuterJoinGroup(typedObj["table"]) as boolean ||
            isDual(typedObj["table"]) as boolean ||
            Array.isArray(typedObj["table"]) &&
            typedObj["table"].every((e: any) =>
                isFrom(e) as boolean
            )) &&
        (typedObj["columns"] === null ||
            Array.isArray(typedObj["columns"]) &&
            typedObj["columns"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typeof typedObj["values"] === "undefined" ||
            isSelect(typedObj["values"]) as boolean ||
            (typedObj["values"] !== null &&
                typeof typedObj["values"] === "object" ||
                typeof typedObj["values"] === "function") &&
            typedObj["values"]["type"] === "values" &&
            Array.isArray(typedObj["values"]["values"]) &&
            typedObj["values"]["values"].every((e: any) =>
                isInsertReplaceValue(e) as boolean
            )) &&
        (typeof typedObj["set"] === "undefined" ||
            Array.isArray(typedObj["set"]) &&
            typedObj["set"].every((e: any) =>
                isSetList(e) as boolean
            )) &&
        (typedObj["partition"] === null ||
            Array.isArray(typedObj["partition"]) &&
            typedObj["partition"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typedObj["prefix"] === "" ||
            typedObj["prefix"] === "low_priority" ||
            typedObj["prefix"] === "ignore" ||
            typedObj["prefix"] === "into" ||
            typedObj["prefix"] === "ignore into" ||
            typedObj["prefix"] === "low_priority ignore" ||
            typedObj["prefix"] === "low_priority into" ||
            typedObj["prefix"] === "low_priority ignore into" ||
            typedObj["prefix"] === "delayed" ||
            typedObj["prefix"] === "delayed ignore" ||
            typedObj["prefix"] === "delayed into" ||
            typedObj["prefix"] === "delayed ignore into" ||
            typedObj["prefix"] === "high_priority" ||
            typedObj["prefix"] === "high_priority ignore" ||
            typedObj["prefix"] === "high_priority into" ||
            typedObj["prefix"] === "high_priority ignore into") &&
        (typedObj["on_duplicate_update"] === null ||
            (typedObj["on_duplicate_update"] !== null &&
                typeof typedObj["on_duplicate_update"] === "object" ||
                typeof typedObj["on_duplicate_update"] === "function") &&
            typedObj["on_duplicate_update"]["keyword"] === "on duplicate key update" &&
            (typedObj["on_duplicate_update"]["row_alias"] === null ||
                (typedObj["on_duplicate_update"]["row_alias"] !== null &&
                    typeof typedObj["on_duplicate_update"]["row_alias"] === "object" ||
                    typeof typedObj["on_duplicate_update"]["row_alias"] === "function") &&
                typeof typedObj["on_duplicate_update"]["row_alias"]["name"] === "string" &&
                (typedObj["on_duplicate_update"]["row_alias"]["columns"] === null ||
                    Array.isArray(typedObj["on_duplicate_update"]["row_alias"]["columns"]) &&
                    typedObj["on_duplicate_update"]["row_alias"]["columns"].every((e: any) =>
                        typeof e === "string"
                    ))) &&
            Array.isArray(typedObj["on_duplicate_update"]["set"]) &&
            typedObj["on_duplicate_update"]["set"].every((e: any) =>
                isSetList(e) as boolean
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isUpdate(obj: unknown): obj is Update {
    const typedObj = obj as Update
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "update" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                e === "low_priority"
            )) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        (typedObj["table"] === null ||
            isLeftmostJoinGroup(typedObj["table"]) as boolean ||
            Array.isArray(typedObj["table"]) &&
            typedObj["table"].every((e: any) =>
                isFrom(e) as boolean
            )) &&
        Array.isArray(typedObj["set"]) &&
        typedObj["set"].every((e: any) =>
            isSetList(e) as boolean
        ) &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        (typedObj["orderby"] === null ||
            Array.isArray(typedObj["orderby"]) &&
            typedObj["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typedObj["limit"] === null ||
            isLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteTableRef(obj: unknown): obj is DeleteTableRef {
    const typedObj = obj as DeleteTableRef
    return (
        (isBaseFrom(typedObj) as boolean ||
            isJoin(typedObj) as boolean ||
            isTableExpr(typedObj) as boolean ||
            isJoinGroup(typedObj) as boolean ||
            isOdbcOuterJoinGroup(typedObj) as boolean)
    )
}

export function isDeleteTableRefList(obj: unknown): obj is DeleteTableRefList {
    const typedObj = obj as DeleteTableRefList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isDeleteTableRef(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isDeleteTableRef(typedObj["0"]) as boolean
    )
}

export function isDeleteTargetNameList(obj: unknown): obj is DeleteTargetNameList {
    const typedObj = obj as DeleteTargetNameList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isDeleteTargetName(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isDeleteTargetName(typedObj["0"]) as boolean
    )
}

export function isDeleteImplicitTargetList(obj: unknown): obj is DeleteImplicitTargetList {
    const typedObj = obj as DeleteImplicitTargetList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isDeleteImplicitTarget(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isDeleteImplicitTarget(typedObj["0"]) as boolean &&
        typedObj["length"] === 1
    )
}

export function isDeleteSingleFrom(obj: unknown): obj is DeleteSingleFrom {
    const typedObj = obj as DeleteSingleFrom
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        typeof typedObj["table"] === "string" &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["partition"] === "undefined" ||
            Array.isArray(typedObj["partition"]) &&
            typedObj["partition"].every((e: any) =>
                typeof e === "string"
            )) &&
        typeof typedObj["addition"] === "undefined" &&
        typeof typedObj["join"] === "undefined" &&
        typeof typedObj["index_hints"] === "undefined" &&
        typeof typedObj["parentheses"] === "undefined" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteSingleFromAliased(obj: unknown): obj is DeleteSingleFromAliased {
    const typedObj = obj as DeleteSingleFromAliased
    return (
        isDeleteSingleFrom(typedObj) as boolean &&
        typeof typedObj["as"] === "string"
    )
}

export function isDeleteSingleFromPartitioned(obj: unknown): obj is DeleteSingleFromPartitioned {
    const typedObj = obj as DeleteSingleFromPartitioned
    return (
        isDeleteSingleFrom(typedObj) as boolean &&
        typedObj["as"] === null &&
        Array.isArray(typedObj["partition"]) &&
        typedObj["partition"].every((e: any) =>
            typeof e === "string"
        )
    )
}

export function isDeleteSingleFromList(obj: unknown): obj is DeleteSingleFromList {
    const typedObj = obj as DeleteSingleFromList
    return (
        (Array.isArray(typedObj) &&
            typedObj.every((e: any) =>
                isDeleteSingleFromAliased(e) as boolean
            ) &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            isDeleteSingleFromAliased(typedObj["0"]) as boolean &&
            typedObj["length"] === 1 ||
            Array.isArray(typedObj) &&
            typedObj.every((e: any) =>
                isDeleteSingleFromPartitioned(e) as boolean
            ) &&
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            isDeleteSingleFromPartitioned(typedObj["0"]) as boolean &&
            typedObj["length"] === 1)
    )
}

export function isDeleteUsingFromList(obj: unknown): obj is DeleteUsingFromList {
    const typedObj = obj as DeleteUsingFromList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isDeleteTargetName(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isDeleteTargetName(typedObj["0"]) as boolean &&
        typedObj["length"] === 1
    )
}

export function isDeleteLimitValueList(obj: unknown): obj is DeleteLimitValueList {
    const typedObj = obj as DeleteLimitValueList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isLimitValue(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isLimitValue(typedObj["0"]) as boolean &&
        typedObj["length"] === 1
    )
}

export function isDeleteTargetNamePairList(obj: unknown): obj is DeleteTargetNamePairList {
    const typedObj = obj as DeleteTargetNamePairList
    return (
        Array.isArray(typedObj) &&
        typedObj.every((e: any) =>
            isDeleteTargetName(e) as boolean
        ) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isDeleteTargetName(typedObj["0"]) as boolean &&
        isDeleteTargetName(typedObj["1"]) as boolean
    )
}

export function isDeletePriority(obj: unknown): obj is DeletePriority {
    const typedObj = obj as DeletePriority
    return (
        (typedObj === "low_priority" ||
            typedObj === "quick")
    )
}

export function isDeleteTargetName(obj: unknown): obj is DeleteTargetName {
    const typedObj = obj as DeleteTargetName
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        typeof typedObj["table"] === "string" &&
        typedObj["as"] === null &&
        typeof typedObj["addition"] === "undefined" &&
        typeof typedObj["join"] === "undefined" &&
        typeof typedObj["partition"] === "undefined" &&
        typeof typedObj["index_hints"] === "undefined" &&
        typeof typedObj["parentheses"] === "undefined" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteImplicitTarget(obj: unknown): obj is DeleteImplicitTarget {
    const typedObj = obj as DeleteImplicitTarget
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["db"] === null ||
            typeof typedObj["db"] === "string") &&
        typeof typedObj["table"] === "string" &&
        (typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        typedObj["addition"] === true
    )
}

export function isDeleteSingleTableNoUsing(obj: unknown): obj is DeleteSingleTableNoUsing {
    const typedObj = obj as DeleteSingleTableNoUsing
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "delete" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                isDeletePriority(e) as boolean
            )) &&
        (typeof typedObj["quick"] === "undefined" ||
            typedObj["quick"] === null) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        isDeleteImplicitTargetList(typedObj["table"]) as boolean &&
        isDeleteUsingFromList(typedObj["from"]) as boolean &&
        typedObj["using"] === null &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        (typedObj["orderby"] === null ||
            Array.isArray(typedObj["orderby"]) &&
            typedObj["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typedObj["limit"] === null ||
            isDeleteLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteSingleTableAliased(obj: unknown): obj is DeleteSingleTableAliased {
    const typedObj = obj as DeleteSingleTableAliased
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "delete" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                isDeletePriority(e) as boolean
            )) &&
        (typeof typedObj["quick"] === "undefined" ||
            typedObj["quick"] === null) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        isDeleteImplicitTargetList(typedObj["table"]) as boolean &&
        isDeleteSingleFromList(typedObj["from"]) as boolean &&
        typedObj["using"] === null &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        (typedObj["orderby"] === null ||
            Array.isArray(typedObj["orderby"]) &&
            typedObj["orderby"].every((e: any) =>
                isOrderBy(e) as boolean
            )) &&
        (typedObj["limit"] === null ||
            isDeleteLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteSingleTableUsing(obj: unknown): obj is DeleteSingleTableUsing {
    const typedObj = obj as DeleteSingleTableUsing
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "delete" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                isDeletePriority(e) as boolean
            )) &&
        (typeof typedObj["quick"] === "undefined" ||
            typedObj["quick"] === null) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        isDeleteImplicitTargetList(typedObj["table"]) as boolean &&
        isDeleteUsingFromList(typedObj["from"]) as boolean &&
        (isLeftmostJoinGroup(typedObj["using"]) as boolean ||
            isDeleteTableRefList(typedObj["using"]) as boolean) &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        typedObj["orderby"] === null &&
        typedObj["limit"] === null &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteSingleTable(obj: unknown): obj is DeleteSingleTable {
    const typedObj = obj as DeleteSingleTable
    return (
        (isDeleteSingleTableNoUsing(typedObj) as boolean ||
            isDeleteSingleTableAliased(typedObj) as boolean ||
            isDeleteSingleTableUsing(typedObj) as boolean)
    )
}

export function isDeleteLimit(obj: unknown): obj is DeleteLimit {
    const typedObj = obj as DeleteLimit
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["seperator"] === "" &&
        isDeleteLimitValueList(typedObj["value"]) as boolean &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteTargets(obj: unknown): obj is DeleteTargets {
    const typedObj = obj as DeleteTargets
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "delete" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                isDeletePriority(e) as boolean
            )) &&
        (typeof typedObj["quick"] === "undefined" ||
            typedObj["quick"] === null) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        isDeleteTargetNameList(typedObj["table"]) as boolean &&
        (isLeftmostJoinGroup(typedObj["from"]) as boolean ||
            isDeleteTableRefList(typedObj["from"]) as boolean) &&
        typedObj["using"] === null &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        typedObj["orderby"] === null &&
        typedObj["limit"] === null &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDeleteFromTargets(obj: unknown): obj is DeleteFromTargets {
    const typedObj = obj as DeleteFromTargets
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["with"] === null ||
            Array.isArray(typedObj["with"]) &&
            typedObj["with"].every((e: any) =>
                isWith(e) as boolean
            )) &&
        typedObj["type"] === "delete" &&
        (typeof typedObj["priority"] === "undefined" ||
            Array.isArray(typedObj["priority"]) &&
            typedObj["priority"].every((e: any) =>
                isDeletePriority(e) as boolean
            )) &&
        (typeof typedObj["quick"] === "undefined" ||
            typedObj["quick"] === null) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            typedObj["ignore"] === "ignore") &&
        (typeof typedObj["optimizer_hints"] === "undefined" ||
            Array.isArray(typedObj["optimizer_hints"]) &&
            typedObj["optimizer_hints"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                (e["name"] === "JOIN_PREFIX" ||
                    e["name"] === "JOIN_ORDER" ||
                    e["name"] === "JOIN_SUFFIX" ||
                    e["name"] === "BKA" ||
                    e["name"] === "NO_BKA" ||
                    e["name"] === "BNL" ||
                    e["name"] === "NO_BNL" ||
                    e["name"] === "HASH_JOIN" ||
                    e["name"] === "NO_HASH_JOIN" ||
                    e["name"] === "MERGE" ||
                    e["name"] === "NO_MERGE" ||
                    e["name"] === "DERIVED_CONDITION_PUSHDOWN" ||
                    e["name"] === "NO_DERIVED_CONDITION_PUSHDOWN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["tables"]) &&
                e["tables"].every((e: any) =>
                    isOptimizerHintTable(e) as boolean
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "INDEX" ||
                    e["name"] === "NO_INDEX" ||
                    e["name"] === "INDEX_MERGE" ||
                    e["name"] === "NO_INDEX_MERGE" ||
                    e["name"] === "MRR" ||
                    e["name"] === "NO_MRR" ||
                    e["name"] === "SKIP_SCAN" ||
                    e["name"] === "NO_SKIP_SCAN" ||
                    e["name"] === "JOIN_INDEX" ||
                    e["name"] === "NO_JOIN_INDEX" ||
                    e["name"] === "GROUP_INDEX" ||
                    e["name"] === "NO_GROUP_INDEX" ||
                    e["name"] === "ORDER_INDEX" ||
                    e["name"] === "NO_ORDER_INDEX" ||
                    e["name"] === "NO_ICP" ||
                    e["name"] === "NO_RANGE_OPTIMIZATION") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                isOptimizerHintTable(e["table"]) as boolean &&
                Array.isArray(e["indexes"]) &&
                e["indexes"].every((e: any) =>
                    typeof e === "string"
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "JOIN_FIXED_ORDER" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["name"] === "SEMIJOIN" ||
                    e["name"] === "NO_SEMIJOIN") &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                Array.isArray(e["strategies"]) &&
                e["strategies"].every((e: any) =>
                (e === "FIRSTMATCH" ||
                    e === "LOOSESCAN" ||
                    e === "MATERIALIZATION" ||
                    e === "DUPSWEEDOUT")
                ) ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SUBQUERY" &&
                (typeof e["queryBlock"] === "undefined" ||
                    typeof e["queryBlock"] === "string") &&
                (e["strategy"] === "MATERIALIZATION" ||
                    e["strategy"] === "INTOEXISTS") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "QB_NAME" &&
                typeof e["queryBlock"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "RESOURCE_GROUP" &&
                typeof e["group"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "MAX_EXECUTION_TIME" &&
                typeof e["value"] === "number" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["name"] === "SET_VAR" &&
                typeof e["variable"] === "string" &&
                isOptimizerHintValue(e["value"]) as boolean ||
                isOptimizerGenericHint(e) as boolean)
            )) &&
        typedObj["table"] === null &&
        isDeleteTargetNamePairList(typedObj["from"]) as boolean &&
        (isLeftmostJoinGroup(typedObj["using"]) as boolean ||
            isDeleteTableRefList(typedObj["using"]) as boolean) &&
        (typedObj["where"] === null ||
            isNestedQueryAst(typedObj["where"]) as boolean ||
            isStringValueExpr(typedObj["where"]) as boolean ||
            isNumberValueExpr(typedObj["where"]) as boolean ||
            isBoolValueExpr(typedObj["where"]) as boolean ||
            isNullValueExpr(typedObj["where"]) as boolean ||
            isColumnRefItem(typedObj["where"]) as boolean ||
            isVar(typedObj["where"]) as boolean ||
            isFunction(typedObj["where"]) as boolean ||
            isCase(typedObj["where"]) as boolean ||
            isAggrFunc(typedObj["where"]) as boolean ||
            isBinary(typedObj["where"]) as boolean ||
            isUnary(typedObj["where"]) as boolean ||
            isCast(typedObj["where"]) as boolean ||
            isExtractFunc(typedObj["where"]) as boolean ||
            isAssign(typedObj["where"]) as boolean ||
            isFulltextSearch(typedObj["where"]) as boolean ||
            isParamMarker(typedObj["where"]) as boolean) &&
        typedObj["orderby"] === null &&
        typedObj["limit"] === null &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDelete(obj: unknown): obj is Delete {
    const typedObj = obj as Delete
    return (
        (isDeleteSingleTableNoUsing(typedObj) as boolean ||
            isDeleteSingleTableAliased(typedObj) as boolean ||
            isDeleteSingleTableUsing(typedObj) as boolean ||
            isDeleteTargets(typedObj) as boolean ||
            isDeleteFromTargets(typedObj) as boolean)
    )
}

export function isAlter(obj: unknown): obj is Alter {
    const typedObj = obj as Alter
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["keyword"] === "table" &&
        Array.isArray(typedObj["table"]) &&
        typedObj["table"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            (e["db"] === null ||
                typeof e["db"] === "string") &&
            typeof e["table"] === "string"
        ) &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isAlterExpr(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isAlterIndexVisibility(obj: unknown): obj is AlterIndexVisibility {
    const typedObj = obj as AlterIndexVisibility
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["action"] === "alter index" &&
        typedObj["keyword"] === "index" &&
        typedObj["resource"] === "index" &&
        typeof typedObj["index"] === "string" &&
        (typedObj["visibility"] === "VISIBLE" ||
            typedObj["visibility"] === "INVISIBLE")
    )
}

export function isAlterExpr(obj: unknown): obj is AlterExpr {
    const typedObj = obj as AlterExpr
    return (
        (isAlterIndexVisibility(typedObj) as boolean ||
            isAlterAddColumn(typedObj) as boolean ||
            isAlterDropColumn(typedObj) as boolean ||
            isAlterModifyColumn(typedObj) as boolean ||
            isAlterChangeColumn(typedObj) as boolean ||
            isAlterRenameTable(typedObj) as boolean ||
            isAlterRenameColumn(typedObj) as boolean ||
            isAlterRenameIndex(typedObj) as boolean ||
            isAlterColumnVisibility(typedObj) as boolean ||
            isAlterSetColumnDefault(typedObj) as boolean ||
            isAlterDropColumnDefault(typedObj) as boolean ||
            isAlterAddIndex(typedObj) as boolean ||
            isAlterDropIndex(typedObj) as boolean ||
            isAlterDropKey(typedObj) as boolean ||
            isAlterAddConstraint(typedObj) as boolean ||
            isAlterDropConstraint(typedObj) as boolean ||
            isAlterEnforcedConstraint(typedObj) as boolean ||
            isAlterAddPartition(typedObj) as boolean ||
            isAlterAddPartitionCount(typedObj) as boolean ||
            isAlterPartitionBy(typedObj) as boolean ||
            isAlterRemovePartitioning(typedObj) as boolean ||
            isAlterReorganizePartition(typedObj) as boolean ||
            isAlterExchangePartition(typedObj) as boolean ||
            isAlterDropPartition(typedObj) as boolean ||
            isAlterOperatePartition(typedObj) as boolean ||
            isAlterCoalescePartition(typedObj) as boolean ||
            isAlterAlgorithm(typedObj) as boolean ||
            isAlterLock(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "engine" &&
            typedObj["keyword"] === "engine" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["engine"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "auto_increment" &&
            typedObj["keyword"] === "auto_increment" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["auto_increment"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "avg_row_length" &&
            typedObj["keyword"] === "avg_row_length" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["avg_row_length"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "key_block_size" &&
            typedObj["keyword"] === "key_block_size" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["key_block_size"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "max_rows" &&
            typedObj["keyword"] === "max_rows" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["max_rows"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "min_rows" &&
            typedObj["keyword"] === "min_rows" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["min_rows"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_sample_pages" &&
            typedObj["keyword"] === "stats_sample_pages" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["stats_sample_pages"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "checksum" &&
            typedObj["keyword"] === "checksum" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["checksum"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "delay_key_write" &&
            typedObj["keyword"] === "delay_key_write" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["delay_key_write"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "comment" &&
            typedObj["keyword"] === "comment" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["comment"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "compression" &&
            typedObj["keyword"] === "compression" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["compression"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "connection" &&
            typedObj["keyword"] === "connection" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["connection"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "data directory" &&
            typedObj["keyword"] === "data directory" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["data directory"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "index directory" &&
            typedObj["keyword"] === "index directory" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["index directory"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "engine_attribute" &&
            typedObj["keyword"] === "engine_attribute" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["engine_attribute"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "secondary_engine_attribute" &&
            typedObj["keyword"] === "secondary_engine_attribute" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["secondary_engine_attribute"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "row_format" &&
            typedObj["keyword"] === "row_format" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["row_format"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "encryption" &&
            typedObj["keyword"] === "encryption" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["encryption"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "charset" &&
            typedObj["keyword"] === "charset" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["charset"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "character set" &&
            typedObj["keyword"] === "character set" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["character set"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default charset" &&
            typedObj["keyword"] === "default charset" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default charset"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default character set" &&
            typedObj["keyword"] === "default character set" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default character set"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "collate" &&
            typedObj["keyword"] === "collate" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["collate"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default collate" &&
            typedObj["keyword"] === "default collate" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default collate"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_persistent" &&
            typedObj["keyword"] === "stats_persistent" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsPersistentValue(typedObj["stats_persistent"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_auto_recalc" &&
            typedObj["keyword"] === "stats_auto_recalc" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsAutoRecalcValue(typedObj["stats_auto_recalc"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "pack_keys" &&
            typedObj["keyword"] === "pack_keys" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isPackKeysValue(typedObj["pack_keys"]) as boolean ||
            isAlterConvertCharset(typedObj) as boolean ||
            isAlterTablespace(typedObj) as boolean ||
            isAlterAddColumnList(typedObj) as boolean ||
            isAlterKeysSwitch(typedObj) as boolean ||
            isAlterOrderBy(typedObj) as boolean ||
            isAlterForce(typedObj) as boolean)
    )
}

export function isAlterSetColumnDefault(obj: unknown): obj is AlterSetColumnDefault {
    const typedObj = obj as AlterSetColumnDefault
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "set default" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isIntervalExprValue(typedObj["default"]) as boolean
    )
}

export function isAlterSetDefault(obj: unknown): obj is AlterSetDefault {
    const typedObj = obj as AlterSetDefault
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "set default" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isIntervalExprValue(typedObj["default"]) as boolean
    )
}

export function isAlterDropColumnDefault(obj: unknown): obj is AlterDropColumnDefault {
    const typedObj = obj as AlterDropColumnDefault
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "drop default" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["column"]) as boolean
    )
}

export function isAlterDropDefault(obj: unknown): obj is AlterDropDefault {
    const typedObj = obj as AlterDropDefault
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "drop default" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["column"]) as boolean
    )
}

export function isAlterAddColumnList(obj: unknown): obj is AlterAddColumnList {
    const typedObj = obj as AlterAddColumnList
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "add" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "column") &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isCreateColumnDefinition(e) as boolean
        )
    )
}

export function isAlterKeysSwitch(obj: unknown): obj is AlterKeysSwitch {
    const typedObj = obj as AlterKeysSwitch
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "keys" &&
        (typedObj["action"] === "disable" ||
            typedObj["action"] === "enable")
    )
}

export function isAlterOrderBy(obj: unknown): obj is AlterOrderBy {
    const typedObj = obj as AlterOrderBy
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "order" &&
        typedObj["action"] === "order by" &&
        Array.isArray(typedObj["orderby"]) &&
        typedObj["orderby"].every((e: any) =>
            isOrderBy(e) as boolean
        )
    )
}

export function isAlterForce(obj: unknown): obj is AlterForce {
    const typedObj = obj as AlterForce
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "force" &&
        typedObj["action"] === "force"
    )
}

export function isAlterTablespace(obj: unknown): obj is AlterTablespace {
    const typedObj = obj as AlterTablespace
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "tablespace" &&
        (typedObj["action"] === "discard" ||
            typedObj["action"] === "import") &&
        typedObj["keyword"] === "tablespace"
    )
}

export function isAlterColumnPosition(obj: unknown): obj is AlterColumnPosition {
    const typedObj = obj as AlterColumnPosition
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typeof typedObj["keyword"] === "string" &&
            typeof typedObj["expr"] === "undefined" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typeof typedObj["keyword"] === "string" &&
            isColumnRefItem(typedObj["expr"]) as boolean)
    )
}

export function isAlterAddColumn(obj: unknown): obj is AlterAddColumn {
    const typedObj = obj as AlterAddColumn
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "add" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "COLUMN") &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isDataType(typedObj["definition"]) as boolean &&
        (typedObj["suffix"] === null ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            typeof typedObj["suffix"]["expr"] === "undefined" ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            isColumnRefItem(typedObj["suffix"]["expr"]) as boolean) &&
        (typeof typedObj["validation"] === "undefined" ||
            typedObj["validation"] === "WITH VALIDATION" ||
            typedObj["validation"] === "WITHOUT VALIDATION") &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["nullable"] === "undefined" ||
            isLiteralNotNull(typedObj["nullable"]) as boolean ||
            isLiteralNull(typedObj["nullable"]) as boolean) &&
        (typeof typedObj["default_val"] === "undefined" ||
            (typedObj["default_val"] !== null &&
                typeof typedObj["default_val"] === "object" ||
                typeof typedObj["default_val"] === "function") &&
            typedObj["default_val"]["type"] === "default" &&
            isIntervalExprValue(typedObj["default_val"]["value"]) as boolean) &&
        (typeof typedObj["on_update"] === "undefined" ||
            isOnUpdateCurrentTimestamp(typedObj["on_update"]) as boolean) &&
        (typeof typedObj["auto_increment"] === "undefined" ||
            typedObj["auto_increment"] === "auto_increment") &&
        (typeof typedObj["unique"] === "undefined" ||
            typedObj["unique"] === "unique" ||
            typedObj["unique"] === "unique key") &&
        (typeof typedObj["primary_key"] === "undefined" ||
            typedObj["primary_key"] === "key" ||
            typedObj["primary_key"] === "primary key") &&
        (typeof typedObj["comment"] === "undefined" ||
            isKeywordComment(typedObj["comment"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["srid"] === "undefined" ||
            typeof typedObj["srid"] === "number") &&
        (typeof typedObj["column_format"] === "undefined" ||
            (typedObj["column_format"] !== null &&
                typeof typedObj["column_format"] === "object" ||
                typeof typedObj["column_format"] === "function") &&
            typeof typedObj["column_format"]["type"] === "string" &&
            typeof typedObj["column_format"]["value"] === "string") &&
        (typeof typedObj["storage"] === "undefined" ||
            (typedObj["storage"] !== null &&
                typeof typedObj["storage"] === "object" ||
                typeof typedObj["storage"] === "function") &&
            typeof typedObj["storage"]["type"] === "string" &&
            typeof typedObj["storage"]["value"] === "string") &&
        (typeof typedObj["reference_definition"] === "undefined" ||
            isReferenceDefinition(typedObj["reference_definition"]) as boolean) &&
        (typeof typedObj["character_set"] === "undefined" ||
            (typedObj["character_set"] !== null &&
                typeof typedObj["character_set"] === "object" ||
                typeof typedObj["character_set"] === "function") &&
            typedObj["character_set"]["type"] === "CHARACTER SET" &&
            isDefaultValue(typedObj["character_set"]["value"]) as boolean &&
            typedObj["character_set"]["symbol"] === null) &&
        (typeof typedObj["check"] === "undefined" ||
            (typedObj["check"] !== null &&
                typeof typedObj["check"] === "object" ||
                typeof typedObj["check"] === "function") &&
            typedObj["check"]["constraint_type"] === "check" &&
            (typedObj["check"]["keyword"] === null ||
                typedObj["check"]["keyword"] === "constraint") &&
            (typedObj["check"]["constraint"] === null ||
                typeof typedObj["check"]["constraint"] === "string") &&
            Array.isArray(typedObj["check"]["definition"]) &&
            typedObj["check"]["definition"].every((e: any) =>
                isBinary(e) as boolean
            ) &&
            (typedObj["check"]["enforced"] === "" ||
                typedObj["check"]["enforced"] === "enforced" ||
                typedObj["check"]["enforced"] === "not enforced") &&
            typedObj["check"]["resource"] === "constraint") &&
        (typeof typedObj["generated"] === "undefined" ||
            (typedObj["generated"] !== null &&
                typeof typedObj["generated"] === "object" ||
                typeof typedObj["generated"] === "function") &&
            typedObj["generated"]["type"] === "generated" &&
            isIntervalExprValue(typedObj["generated"]["expr"]) as boolean &&
            typeof typedObj["generated"]["value"] === "string" &&
            (typeof typedObj["generated"]["storage_type"] === "undefined" ||
                typedObj["generated"]["storage_type"] === "stored" ||
                typedObj["generated"]["storage_type"] === "virtual"))
    )
}

export function isAlterDropColumn(obj: unknown): obj is AlterDropColumn {
    const typedObj = obj as AlterDropColumn
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "drop" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "COLUMN") &&
        isColumnRefItem(typedObj["column"]) as boolean
    )
}

export function isAlterModifyColumn(obj: unknown): obj is AlterModifyColumn {
    const typedObj = obj as AlterModifyColumn
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "modify" &&
        (typedObj["keyword"] === null ||
            typedObj["keyword"] === "COLUMN") &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isDataType(typedObj["definition"]) as boolean &&
        (typedObj["suffix"] === null ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            typeof typedObj["suffix"]["expr"] === "undefined" ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            isColumnRefItem(typedObj["suffix"]["expr"]) as boolean) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["nullable"] === "undefined" ||
            isLiteralNotNull(typedObj["nullable"]) as boolean ||
            isLiteralNull(typedObj["nullable"]) as boolean) &&
        (typeof typedObj["default_val"] === "undefined" ||
            (typedObj["default_val"] !== null &&
                typeof typedObj["default_val"] === "object" ||
                typeof typedObj["default_val"] === "function") &&
            typedObj["default_val"]["type"] === "default" &&
            isIntervalExprValue(typedObj["default_val"]["value"]) as boolean) &&
        (typeof typedObj["on_update"] === "undefined" ||
            isOnUpdateCurrentTimestamp(typedObj["on_update"]) as boolean) &&
        (typeof typedObj["auto_increment"] === "undefined" ||
            typedObj["auto_increment"] === "auto_increment") &&
        (typeof typedObj["unique"] === "undefined" ||
            typedObj["unique"] === "unique" ||
            typedObj["unique"] === "unique key") &&
        (typeof typedObj["primary_key"] === "undefined" ||
            typedObj["primary_key"] === "key" ||
            typedObj["primary_key"] === "primary key") &&
        (typeof typedObj["comment"] === "undefined" ||
            isKeywordComment(typedObj["comment"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["srid"] === "undefined" ||
            typeof typedObj["srid"] === "number") &&
        (typeof typedObj["column_format"] === "undefined" ||
            (typedObj["column_format"] !== null &&
                typeof typedObj["column_format"] === "object" ||
                typeof typedObj["column_format"] === "function") &&
            typeof typedObj["column_format"]["type"] === "string" &&
            typeof typedObj["column_format"]["value"] === "string") &&
        (typeof typedObj["storage"] === "undefined" ||
            (typedObj["storage"] !== null &&
                typeof typedObj["storage"] === "object" ||
                typeof typedObj["storage"] === "function") &&
            typeof typedObj["storage"]["type"] === "string" &&
            typeof typedObj["storage"]["value"] === "string") &&
        (typeof typedObj["reference_definition"] === "undefined" ||
            isReferenceDefinition(typedObj["reference_definition"]) as boolean) &&
        (typeof typedObj["character_set"] === "undefined" ||
            (typedObj["character_set"] !== null &&
                typeof typedObj["character_set"] === "object" ||
                typeof typedObj["character_set"] === "function") &&
            typedObj["character_set"]["type"] === "CHARACTER SET" &&
            isDefaultValue(typedObj["character_set"]["value"]) as boolean &&
            typedObj["character_set"]["symbol"] === null) &&
        (typeof typedObj["check"] === "undefined" ||
            (typedObj["check"] !== null &&
                typeof typedObj["check"] === "object" ||
                typeof typedObj["check"] === "function") &&
            typedObj["check"]["constraint_type"] === "check" &&
            (typedObj["check"]["keyword"] === null ||
                typedObj["check"]["keyword"] === "constraint") &&
            (typedObj["check"]["constraint"] === null ||
                typeof typedObj["check"]["constraint"] === "string") &&
            Array.isArray(typedObj["check"]["definition"]) &&
            typedObj["check"]["definition"].every((e: any) =>
                isBinary(e) as boolean
            ) &&
            (typedObj["check"]["enforced"] === "" ||
                typedObj["check"]["enforced"] === "enforced" ||
                typedObj["check"]["enforced"] === "not enforced") &&
            typedObj["check"]["resource"] === "constraint") &&
        (typeof typedObj["generated"] === "undefined" ||
            (typedObj["generated"] !== null &&
                typeof typedObj["generated"] === "object" ||
                typeof typedObj["generated"] === "function") &&
            typedObj["generated"]["type"] === "generated" &&
            isIntervalExprValue(typedObj["generated"]["expr"]) as boolean &&
            typeof typedObj["generated"]["value"] === "string" &&
            (typeof typedObj["generated"]["storage_type"] === "undefined" ||
                typedObj["generated"]["storage_type"] === "stored" ||
                typedObj["generated"]["storage_type"] === "virtual"))
    )
}

export function isAlterChangeColumn(obj: unknown): obj is AlterChangeColumn {
    const typedObj = obj as AlterChangeColumn
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "change" &&
        (typedObj["keyword"] === null ||
            typedObj["keyword"] === "COLUMN") &&
        isColumnRefItem(typedObj["old_column"]) as boolean &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isDataType(typedObj["definition"]) as boolean &&
        (typedObj["suffix"] === null ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            typeof typedObj["suffix"]["expr"] === "undefined" ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typeof typedObj["suffix"]["keyword"] === "string" &&
            isColumnRefItem(typedObj["suffix"]["expr"]) as boolean) &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["nullable"] === "undefined" ||
            isLiteralNotNull(typedObj["nullable"]) as boolean ||
            isLiteralNull(typedObj["nullable"]) as boolean) &&
        (typeof typedObj["default_val"] === "undefined" ||
            (typedObj["default_val"] !== null &&
                typeof typedObj["default_val"] === "object" ||
                typeof typedObj["default_val"] === "function") &&
            typedObj["default_val"]["type"] === "default" &&
            isIntervalExprValue(typedObj["default_val"]["value"]) as boolean) &&
        (typeof typedObj["on_update"] === "undefined" ||
            isOnUpdateCurrentTimestamp(typedObj["on_update"]) as boolean) &&
        (typeof typedObj["auto_increment"] === "undefined" ||
            typedObj["auto_increment"] === "auto_increment") &&
        (typeof typedObj["unique"] === "undefined" ||
            typedObj["unique"] === "unique" ||
            typedObj["unique"] === "unique key") &&
        (typeof typedObj["primary_key"] === "undefined" ||
            typedObj["primary_key"] === "key" ||
            typedObj["primary_key"] === "primary key") &&
        (typeof typedObj["comment"] === "undefined" ||
            isKeywordComment(typedObj["comment"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["srid"] === "undefined" ||
            typeof typedObj["srid"] === "number") &&
        (typeof typedObj["column_format"] === "undefined" ||
            (typedObj["column_format"] !== null &&
                typeof typedObj["column_format"] === "object" ||
                typeof typedObj["column_format"] === "function") &&
            typeof typedObj["column_format"]["type"] === "string" &&
            typeof typedObj["column_format"]["value"] === "string") &&
        (typeof typedObj["storage"] === "undefined" ||
            (typedObj["storage"] !== null &&
                typeof typedObj["storage"] === "object" ||
                typeof typedObj["storage"] === "function") &&
            typeof typedObj["storage"]["type"] === "string" &&
            typeof typedObj["storage"]["value"] === "string") &&
        (typeof typedObj["reference_definition"] === "undefined" ||
            isReferenceDefinition(typedObj["reference_definition"]) as boolean) &&
        (typeof typedObj["character_set"] === "undefined" ||
            (typedObj["character_set"] !== null &&
                typeof typedObj["character_set"] === "object" ||
                typeof typedObj["character_set"] === "function") &&
            typedObj["character_set"]["type"] === "CHARACTER SET" &&
            isDefaultValue(typedObj["character_set"]["value"]) as boolean &&
            typedObj["character_set"]["symbol"] === null) &&
        (typeof typedObj["check"] === "undefined" ||
            (typedObj["check"] !== null &&
                typeof typedObj["check"] === "object" ||
                typeof typedObj["check"] === "function") &&
            typedObj["check"]["constraint_type"] === "check" &&
            (typedObj["check"]["keyword"] === null ||
                typedObj["check"]["keyword"] === "constraint") &&
            (typedObj["check"]["constraint"] === null ||
                typeof typedObj["check"]["constraint"] === "string") &&
            Array.isArray(typedObj["check"]["definition"]) &&
            typedObj["check"]["definition"].every((e: any) =>
                isBinary(e) as boolean
            ) &&
            (typedObj["check"]["enforced"] === "" ||
                typedObj["check"]["enforced"] === "enforced" ||
                typedObj["check"]["enforced"] === "not enforced") &&
            typedObj["check"]["resource"] === "constraint") &&
        (typeof typedObj["generated"] === "undefined" ||
            (typedObj["generated"] !== null &&
                typeof typedObj["generated"] === "object" ||
                typeof typedObj["generated"] === "function") &&
            typedObj["generated"]["type"] === "generated" &&
            isIntervalExprValue(typedObj["generated"]["expr"]) as boolean &&
            typeof typedObj["generated"]["value"] === "string" &&
            (typeof typedObj["generated"]["storage_type"] === "undefined" ||
                typedObj["generated"]["storage_type"] === "stored" ||
                typedObj["generated"]["storage_type"] === "virtual"))
    )
}

export function isAlterRenameTable(obj: unknown): obj is AlterRenameTable {
    const typedObj = obj as AlterRenameTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "table" &&
        typedObj["action"] === "rename" &&
        (typedObj["keyword"] === null ||
            typedObj["keyword"] === "as" ||
            typedObj["keyword"] === "to") &&
        typeof typedObj["table"] === "string" &&
        (typeof typedObj["database"] === "undefined" ||
            typeof typedObj["database"] === "string")
    )
}

export function isAlterRenameIndex(obj: unknown): obj is AlterRenameIndex {
    const typedObj = obj as AlterRenameIndex
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "index" &&
        typedObj["action"] === "rename" &&
        (typedObj["keyword"] === "index" ||
            typedObj["keyword"] === "key") &&
        typeof typedObj["old_index"] === "string" &&
        typedObj["prefix"] === "to" &&
        typeof typedObj["index"] === "string"
    )
}

export function isAlterColumnVisibility(obj: unknown): obj is AlterColumnVisibility {
    const typedObj = obj as AlterColumnVisibility
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "set visibility" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        (typedObj["visibility"] === "VISIBLE" ||
            typedObj["visibility"] === "INVISIBLE")
    )
}

export function isAlterRenameColumn(obj: unknown): obj is AlterRenameColumn {
    const typedObj = obj as AlterRenameColumn
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "column" &&
        typedObj["action"] === "rename" &&
        typedObj["keyword"] === "column" &&
        isColumnRefItem(typedObj["old_column"]) as boolean &&
        typedObj["prefix"] === "to" &&
        isColumnRefItem(typedObj["column"]) as boolean
    )
}

export function isAlterAddIndex(obj: unknown): obj is AlterAddIndex {
    const typedObj = obj as AlterAddIndex
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "index" &&
        typedObj["action"] === "add" &&
        (typedObj["keyword"] === "index" ||
            typedObj["keyword"] === "key" ||
            typedObj["keyword"] === "fulltext" ||
            typedObj["keyword"] === "spatial" ||
            typedObj["keyword"] === "fulltext key" ||
            typedObj["keyword"] === "spatial key" ||
            typedObj["keyword"] === "fulltext index" ||
            typedObj["keyword"] === "spatial index") &&
        (typeof typedObj["index"] === "undefined" ||
            typedObj["index"] === null ||
            typeof typedObj["index"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isIndexKeyPart(e) as boolean
        ) &&
        (typeof typedObj["index_type"] === "undefined" ||
            typedObj["index_type"] === null ||
            isIndexType(typedObj["index_type"]) as boolean) &&
        (typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
            (isKeywordComment(e) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                typeof e["keyword"] === "undefined" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["keyword"] === "using" &&
                (e["type"] === "btree" ||
                    e["type"] === "hash") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["keyword"] === "undefined" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "with parser" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["expr"] === "string")
            ))
    )
}

export function isAlterDropIndex(obj: unknown): obj is AlterDropIndex {
    const typedObj = obj as AlterDropIndex
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "index" &&
        typedObj["action"] === "drop" &&
        (typedObj["keyword"] === "index" ||
            typedObj["keyword"] === "key") &&
        typeof typedObj["index"] === "string"
    )
}

export function isAlterDropKey(obj: unknown): obj is AlterDropKey {
    const typedObj = obj as AlterDropKey
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "key" &&
        typedObj["action"] === "drop" &&
        (typedObj["keyword"] === "key" ||
            typedObj["keyword"] === "primary key" ||
            typedObj["keyword"] === "foreign key") &&
        typeof typedObj["key"] === "string"
    )
}

export function isAlterAddConstraint(obj: unknown): obj is AlterAddConstraint {
    const typedObj = obj as AlterAddConstraint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "constraint" &&
        typedObj["action"] === "add" &&
        isCreateConstraintDefinition(typedObj["create_definitions"]) as boolean
    )
}

export function isAlterDropConstraint(obj: unknown): obj is AlterDropConstraint {
    const typedObj = obj as AlterDropConstraint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "constraint" &&
        typedObj["action"] === "drop" &&
        (typedObj["keyword"] === "check" ||
            typedObj["keyword"] === "constraint") &&
        typeof typedObj["constraint"] === "string"
    )
}

export function isAlterEnforcedConstraint(obj: unknown): obj is AlterEnforcedConstraint {
    const typedObj = obj as AlterEnforcedConstraint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "constraint" &&
        typedObj["action"] === "alter" &&
        (typedObj["keyword"] === "check" ||
            typedObj["keyword"] === "constraint") &&
        typeof typedObj["constraint"] === "string" &&
        (typedObj["enforced"] === "enforced" ||
            typedObj["enforced"] === "not enforced")
    )
}

export function isAlterAddPartition(obj: unknown): obj is AlterAddPartition {
    const typedObj = obj as AlterAddPartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "add" &&
        typedObj["keyword"] === "PARTITION" &&
        Array.isArray(typedObj["partitions"]) &&
        typedObj["partitions"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            isDefaultValue(e["name"]) as boolean &&
            (e["value"] !== null &&
                typeof e["value"] === "object" ||
                typeof e["value"] === "function") &&
            e["value"]["type"] === "less than" &&
            (isStringValueExpr(e["value"]["expr"]) as boolean ||
                isNumberValueExpr(e["value"]["expr"]) as boolean ||
                isBoolValueExpr(e["value"]["expr"]) as boolean ||
                isNullValueExpr(e["value"]["expr"]) as boolean ||
                isOriginValue(e["value"]["expr"]) as boolean ||
                isNumberValue(e["value"]["expr"]) as boolean ||
                isExprList(e["value"]["expr"]) as boolean) &&
            typeof e["value"]["parentheses"] === "boolean"
        )
    )
}

export function isAlterDropPartition(obj: unknown): obj is AlterDropPartition {
    const typedObj = obj as AlterDropPartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "drop" &&
        typedObj["keyword"] === "PARTITION" &&
        Array.isArray(typedObj["partitions"]) &&
        typedObj["partitions"].every((e: any) =>
            isPartitionItem(e) as boolean
        )
    )
}

export function isPartitionAll(obj: unknown): obj is PartitionAll {
    const typedObj = obj as PartitionAll
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "all" &&
        typedObj["value"] === "ALL"
    )
}

export function isPartitionItem(obj: unknown): obj is PartitionItem {
    const typedObj = obj as PartitionItem
    return (
        (isDefaultValue(typedObj) as boolean ||
            isPartitionAll(typedObj) as boolean)
    )
}

export function isAlterOperatePartition(obj: unknown): obj is AlterOperatePartition {
    const typedObj = obj as AlterOperatePartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        (typedObj["action"] === "check" ||
            typedObj["action"] === "discard" ||
            typedObj["action"] === "import" ||
            typedObj["action"] === "analyze" ||
            typedObj["action"] === "truncate" ||
            typedObj["action"] === "optimize" ||
            typedObj["action"] === "rebuild" ||
            typedObj["action"] === "repair") &&
        typedObj["keyword"] === "PARTITION" &&
        Array.isArray(typedObj["partitions"]) &&
        typedObj["partitions"].every((e: any) =>
            isPartitionItem(e) as boolean
        ) &&
        (typeof typedObj["suffix"] === "undefined" ||
            (typedObj["suffix"] !== null &&
                typeof typedObj["suffix"] === "object" ||
                typeof typedObj["suffix"] === "function") &&
            typedObj["suffix"]["keyword"] === "TABLESPACE")
    )
}

export function isAlterCoalescePartition(obj: unknown): obj is AlterCoalescePartition {
    const typedObj = obj as AlterCoalescePartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "coalesce" &&
        typedObj["keyword"] === "PARTITION" &&
        typeof typedObj["count"] === "number"
    )
}

export function isTablePartitionBy(obj: unknown): obj is TablePartitionBy {
    const typedObj = obj as TablePartitionBy
    return (
        (isTablePartitionByHash(typedObj) as boolean ||
            isTablePartitionByKey(typedObj) as boolean ||
            isTablePartitionByRange(typedObj) as boolean ||
            isTablePartitionByList(typedObj) as boolean)
    )
}

export function isTablePartitionByHash(obj: unknown): obj is TablePartitionByHash {
    const typedObj = obj as TablePartitionByHash
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "partition by" &&
        (typedObj["method"] === "hash" ||
            typedObj["method"] === "linear hash") &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        (typedObj["count"] === null ||
            typeof typedObj["count"] === "number")
    )
}

export function isTablePartitionByKey(obj: unknown): obj is TablePartitionByKey {
    const typedObj = obj as TablePartitionByKey
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "partition by" &&
        (typedObj["method"] === "key" ||
            typedObj["method"] === "linear key") &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        (typedObj["count"] === null ||
            typeof typedObj["count"] === "number")
    )
}

export function isTablePartitionByRange(obj: unknown): obj is TablePartitionByRange {
    const typedObj = obj as TablePartitionByRange
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "partition by" &&
        typedObj["method"] === "range" &&
        typeof typedObj["columns_keyword"] === "boolean" &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        Array.isArray(typedObj["definitions"]) &&
        typedObj["definitions"].every((e: any) =>
            isPartitionDefinition(e) as boolean
        )
    )
}

export function isTablePartitionByList(obj: unknown): obj is TablePartitionByList {
    const typedObj = obj as TablePartitionByList
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "partition by" &&
        typedObj["method"] === "list" &&
        typeof typedObj["columns_keyword"] === "boolean" &&
        Array.isArray(typedObj["columns"]) &&
        typedObj["columns"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        Array.isArray(typedObj["definitions"]) &&
        typedObj["definitions"].every((e: any) =>
            isPartitionInDefinition(e) as boolean
        )
    )
}

export function isPartitionInDefinition(obj: unknown): obj is PartitionInDefinition {
    const typedObj = obj as PartitionInDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["name"] === "string" &&
        (typedObj["value"] !== null &&
            typeof typedObj["value"] === "object" ||
            typeof typedObj["value"] === "function") &&
        typedObj["value"]["type"] === "in" &&
        (typedObj["value"]["expr"] !== null &&
            typeof typedObj["value"]["expr"] === "object" ||
            typeof typedObj["value"]["expr"] === "function") &&
        typedObj["value"]["expr"]["type"] === "expr_list" &&
        Array.isArray(typedObj["value"]["expr"]["value"]) &&
        typedObj["value"]["expr"]["value"].every((e: any) =>
        (isStringValueExpr(e) as boolean ||
            isNumberValueExpr(e) as boolean ||
            isBoolValueExpr(e) as boolean ||
            isNullValueExpr(e) as boolean ||
            isStringValue(e) as boolean ||
            isNumberValue(e) as boolean ||
            isExprList(e) as boolean)
        ) &&
        typedObj["value"]["expr"]["parentheses"] === true
    )
}

export function isPartitionDefinition(obj: unknown): obj is PartitionDefinition {
    const typedObj = obj as PartitionDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["name"] === "string" &&
        (typedObj["value"] !== null &&
            typeof typedObj["value"] === "object" ||
            typeof typedObj["value"] === "function") &&
        typedObj["value"]["type"] === "less than" &&
        (isStringValueExpr(typedObj["value"]["expr"]) as boolean ||
            isNumberValueExpr(typedObj["value"]["expr"]) as boolean ||
            isBoolValueExpr(typedObj["value"]["expr"]) as boolean ||
            isNullValueExpr(typedObj["value"]["expr"]) as boolean ||
            isOriginValue(typedObj["value"]["expr"]) as boolean ||
            isNumberValue(typedObj["value"]["expr"]) as boolean ||
            isExprList(typedObj["value"]["expr"]) as boolean) &&
        typeof typedObj["value"]["parentheses"] === "boolean"
    )
}

export function isAlterPartitionBy(obj: unknown): obj is AlterPartitionBy {
    const typedObj = obj as AlterPartitionBy
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "partition by" &&
        typedObj["keyword"] === "PARTITION" &&
        isTablePartitionBy(typedObj["partition_by"]) as boolean
    )
}

export function isAlterRemovePartitioning(obj: unknown): obj is AlterRemovePartitioning {
    const typedObj = obj as AlterRemovePartitioning
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "remove partitioning" &&
        typedObj["keyword"] === "PARTITIONING"
    )
}

export function isAlterReorganizePartition(obj: unknown): obj is AlterReorganizePartition {
    const typedObj = obj as AlterReorganizePartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "reorganize" &&
        typedObj["keyword"] === "PARTITION" &&
        Array.isArray(typedObj["names"]) &&
        typedObj["names"].every((e: any) =>
            typeof e === "string"
        ) &&
        Array.isArray(typedObj["partitions"]) &&
        typedObj["partitions"].every((e: any) =>
            isPartitionDefinition(e) as boolean
        )
    )
}

export function isAlterExchangePartition(obj: unknown): obj is AlterExchangePartition {
    const typedObj = obj as AlterExchangePartition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "exchange" &&
        typedObj["keyword"] === "PARTITION" &&
        Array.isArray(typedObj["names"]) &&
        typeof typedObj["names"][0] === "string" &&
        (typedObj["table"] !== null &&
            typeof typedObj["table"] === "object" ||
            typeof typedObj["table"] === "function") &&
        (typedObj["table"]["db"] === null ||
            typeof typedObj["table"]["db"] === "string") &&
        typeof typedObj["table"]["table"] === "string" &&
        (typeof typedObj["validation"] === "undefined" ||
            typedObj["validation"] === "WITH VALIDATION" ||
            typedObj["validation"] === "WITHOUT VALIDATION")
    )
}

export function isAlterAddPartitionCount(obj: unknown): obj is AlterAddPartitionCount {
    const typedObj = obj as AlterAddPartitionCount
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "partition" &&
        typedObj["action"] === "add" &&
        typedObj["keyword"] === "PARTITION" &&
        typeof typedObj["count"] === "number"
    )
}

export function isAlterAlgorithm(obj: unknown): obj is AlterAlgorithm {
    const typedObj = obj as AlterAlgorithm
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "algorithm" &&
        typedObj["keyword"] === "algorithm" &&
        (typedObj["symbol"] === null ||
            typedObj["symbol"] === "=") &&
        typeof typedObj["algorithm"] === "string"
    )
}

export function isAlterLock(obj: unknown): obj is AlterLock {
    const typedObj = obj as AlterLock
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["resource"] === "lock" &&
        typedObj["keyword"] === "lock" &&
        (typedObj["symbol"] === null ||
            typedObj["symbol"] === "=") &&
        typeof typedObj["lock"] === "string"
    )
}

export function isAlterCharsetValue(obj: unknown): obj is AlterCharsetValue {
    const typedObj = obj as AlterCharsetValue
    return (
        (isDefaultValue(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["type"] === "backticks_quote_string" ||
                typedObj["type"] === "single_quote_string" ||
                typedObj["type"] === "double_quote_string") &&
            typeof typedObj["value"] === "string")
    )
}

export function isAlterConvertCharset(obj: unknown): obj is AlterConvertCharset {
    const typedObj = obj as AlterConvertCharset
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["action"] === "convert" &&
        typedObj["resource"] === "charset" &&
        typedObj["keyword"] === "charset" &&
        typeof typedObj["symbol"] === "undefined" &&
        typeof typedObj["charset"] === "string" &&
        (typeof typedObj["collate"] === "undefined" ||
            typeof typedObj["collate"] === "string")
    )
}

export function isAlterTableOption(obj: unknown): obj is AlterTableOption {
    const typedObj = obj as AlterTableOption
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "engine" &&
            typedObj["keyword"] === "engine" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["engine"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "auto_increment" &&
            typedObj["keyword"] === "auto_increment" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["auto_increment"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "avg_row_length" &&
            typedObj["keyword"] === "avg_row_length" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["avg_row_length"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "key_block_size" &&
            typedObj["keyword"] === "key_block_size" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["key_block_size"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "max_rows" &&
            typedObj["keyword"] === "max_rows" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["max_rows"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "min_rows" &&
            typedObj["keyword"] === "min_rows" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["min_rows"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_sample_pages" &&
            typedObj["keyword"] === "stats_sample_pages" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["stats_sample_pages"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "checksum" &&
            typedObj["keyword"] === "checksum" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["checksum"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "delay_key_write" &&
            typedObj["keyword"] === "delay_key_write" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["delay_key_write"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "comment" &&
            typedObj["keyword"] === "comment" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["comment"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "compression" &&
            typedObj["keyword"] === "compression" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["compression"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "connection" &&
            typedObj["keyword"] === "connection" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["connection"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "data directory" &&
            typedObj["keyword"] === "data directory" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["data directory"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "index directory" &&
            typedObj["keyword"] === "index directory" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["index directory"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "engine_attribute" &&
            typedObj["keyword"] === "engine_attribute" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["engine_attribute"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "secondary_engine_attribute" &&
            typedObj["keyword"] === "secondary_engine_attribute" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["secondary_engine_attribute"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "row_format" &&
            typedObj["keyword"] === "row_format" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["row_format"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "encryption" &&
            typedObj["keyword"] === "encryption" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["encryption"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "charset" &&
            typedObj["keyword"] === "charset" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["charset"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "character set" &&
            typedObj["keyword"] === "character set" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["character set"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default charset" &&
            typedObj["keyword"] === "default charset" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default charset"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default character set" &&
            typedObj["keyword"] === "default character set" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default character set"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "collate" &&
            typedObj["keyword"] === "collate" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["collate"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "default collate" &&
            typedObj["keyword"] === "default collate" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isAlterCharsetValue(typedObj["default collate"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_persistent" &&
            typedObj["keyword"] === "stats_persistent" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsPersistentValue(typedObj["stats_persistent"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "stats_auto_recalc" &&
            typedObj["keyword"] === "stats_auto_recalc" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsAutoRecalcValue(typedObj["stats_auto_recalc"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "alter" &&
            typedObj["resource"] === "pack_keys" &&
            typedObj["keyword"] === "pack_keys" &&
            (typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isPackKeysValue(typedObj["pack_keys"]) as boolean ||
            isAlterConvertCharset(typedObj) as boolean)
    )
}

export function isStatsPersistentValue(obj: unknown): obj is StatsPersistentValue {
    const typedObj = obj as StatsPersistentValue
    return (
        (typedObj === "default" ||
            typedObj === "0" ||
            typedObj === "1")
    )
}

export function isStatsAutoRecalcValue(obj: unknown): obj is StatsAutoRecalcValue {
    const typedObj = obj as StatsAutoRecalcValue
    return (
        (typedObj === "default" ||
            typedObj === "0" ||
            typedObj === "1")
    )
}

export function isPackKeysValue(obj: unknown): obj is PackKeysValue {
    const typedObj = obj as PackKeysValue
    return (
        (typedObj === "default" ||
            typedObj === "0" ||
            typedObj === "1")
    )
}

export function isUse(obj: unknown): obj is Use {
    const typedObj = obj as Use
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "use" &&
        typeof typedObj["db"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isKeywordComment(obj: unknown): obj is KeywordComment {
    const typedObj = obj as KeywordComment
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "comment" &&
        typedObj["keyword"] === "comment" &&
        (typeof typedObj["symbol"] === "undefined" ||
            typedObj["symbol"] === null ||
            typedObj["symbol"] === "=") &&
        (typeof typedObj["value"] === "string" ||
            isStringValue(typedObj["value"]) as boolean)
    )
}

export function isCollateExpr(obj: unknown): obj is CollateExpr {
    const typedObj = obj as CollateExpr
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "collate" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "collate") &&
        (typeof typedObj["symbol"] === "undefined" ||
            typedObj["symbol"] === null ||
            typedObj["symbol"] === "=") &&
        (typeof typedObj["value"] === "undefined" ||
            typeof typedObj["value"] === "string") &&
        (typeof typedObj["collate"] === "undefined" ||
            (typedObj["collate"] !== null &&
                typeof typedObj["collate"] === "object" ||
                typeof typedObj["collate"] === "function") &&
            typeof typedObj["collate"]["name"] === "string" &&
            (typedObj["collate"]["symbol"] === null ||
                typedObj["collate"]["symbol"] === "=")) &&
        (typeof typedObj["name"] === "undefined" ||
            typeof typedObj["name"] === "string")
    )
}

export function isMysqlType(obj: unknown): obj is MysqlType {
    const typedObj = obj as MysqlType
    return (
        (typedObj === "CHAR" ||
            typedObj === "VARCHAR" ||
            typedObj === "NCHAR" ||
            typedObj === "NVARCHAR" ||
            typedObj === "CHARACTER VARYING" ||
            typedObj === "BINARY" ||
            typedObj === "VARBINARY" ||
            typedObj === "TINYTEXT" ||
            typedObj === "TEXT" ||
            typedObj === "MEDIUMTEXT" ||
            typedObj === "LONGTEXT" ||
            typedObj === "TINYBLOB" ||
            typedObj === "BLOB" ||
            typedObj === "MEDIUMBLOB" ||
            typedObj === "LONGBLOB" ||
            typedObj === "TINYINT" ||
            typedObj === "SMALLINT" ||
            typedObj === "MEDIUMINT" ||
            typedObj === "INT" ||
            typedObj === "INTEGER" ||
            typedObj === "BIGINT" ||
            typedObj === "SERIAL" ||
            typedObj === "FLOAT" ||
            typedObj === "REAL" ||
            typedObj === "DOUBLE" ||
            typedObj === "DOUBLE PRECISION" ||
            typedObj === "DECIMAL" ||
            typedObj === "DEC" ||
            typedObj === "NUMERIC" ||
            typedObj === "BIT" ||
            typedObj === "DATE" ||
            typedObj === "TIME" ||
            typedObj === "DATETIME" ||
            typedObj === "TIMESTAMP" ||
            typedObj === "YEAR" ||
            typedObj === "BOOLEAN" ||
            typedObj === "BOOL" ||
            typedObj === "JSON" ||
            typedObj === "ENUM" ||
            typedObj === "SET" ||
            typedObj === "GEOMETRY" ||
            typedObj === "POINT" ||
            typedObj === "LINESTRING" ||
            typedObj === "POLYGON" ||
            typedObj === "MULTIPOINT" ||
            typedObj === "MULTILINESTRING" ||
            typedObj === "MULTIPOLYGON" ||
            typedObj === "GEOMETRYCOLLECTION")
    )
}

export function isConvertDataType(obj: unknown): obj is ConvertDataType {
    const typedObj = obj as ConvertDataType
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "datatype" &&
        (typedObj["dataType"] === "CHAR" ||
            typedObj["dataType"] === "VARCHAR" ||
            typedObj["dataType"] === "NCHAR" ||
            typedObj["dataType"] === "NVARCHAR" ||
            typedObj["dataType"] === "CHARACTER VARYING" ||
            typedObj["dataType"] === "BINARY" ||
            typedObj["dataType"] === "VARBINARY" ||
            typedObj["dataType"] === "TINYTEXT" ||
            typedObj["dataType"] === "TEXT" ||
            typedObj["dataType"] === "MEDIUMTEXT" ||
            typedObj["dataType"] === "LONGTEXT" ||
            typedObj["dataType"] === "TINYBLOB" ||
            typedObj["dataType"] === "BLOB" ||
            typedObj["dataType"] === "MEDIUMBLOB" ||
            typedObj["dataType"] === "LONGBLOB" ||
            typedObj["dataType"] === "TINYINT" ||
            typedObj["dataType"] === "SMALLINT" ||
            typedObj["dataType"] === "MEDIUMINT" ||
            typedObj["dataType"] === "INT" ||
            typedObj["dataType"] === "INTEGER" ||
            typedObj["dataType"] === "BIGINT" ||
            typedObj["dataType"] === "SERIAL" ||
            typedObj["dataType"] === "FLOAT" ||
            typedObj["dataType"] === "REAL" ||
            typedObj["dataType"] === "DOUBLE" ||
            typedObj["dataType"] === "DOUBLE PRECISION" ||
            typedObj["dataType"] === "DECIMAL" ||
            typedObj["dataType"] === "DEC" ||
            typedObj["dataType"] === "NUMERIC" ||
            typedObj["dataType"] === "BIT" ||
            typedObj["dataType"] === "DATE" ||
            typedObj["dataType"] === "TIME" ||
            typedObj["dataType"] === "DATETIME" ||
            typedObj["dataType"] === "TIMESTAMP" ||
            typedObj["dataType"] === "YEAR" ||
            typedObj["dataType"] === "BOOLEAN" ||
            typedObj["dataType"] === "BOOL" ||
            typedObj["dataType"] === "JSON" ||
            typedObj["dataType"] === "ENUM" ||
            typedObj["dataType"] === "SET" ||
            typedObj["dataType"] === "GEOMETRY" ||
            typedObj["dataType"] === "POINT" ||
            typedObj["dataType"] === "LINESTRING" ||
            typedObj["dataType"] === "POLYGON" ||
            typedObj["dataType"] === "MULTIPOINT" ||
            typedObj["dataType"] === "MULTILINESTRING" ||
            typedObj["dataType"] === "MULTIPOLYGON" ||
            typedObj["dataType"] === "GEOMETRYCOLLECTION" ||
            typedObj["dataType"] === "SIGNED" ||
            typedObj["dataType"] === "UNSIGNED" ||
            typedObj["dataType"] === "SIGNED INTEGER" ||
            typedObj["dataType"] === "UNSIGNED INTEGER") &&
        (typeof typedObj["length"] === "undefined" ||
            typedObj["length"] === null ||
            typeof typedObj["length"] === "number") &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["scale"] === "undefined" ||
            typedObj["scale"] === null ||
            typeof typedObj["scale"] === "number") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typedObj["suffix"] === null ||
            Array.isArray(typedObj["suffix"]) &&
            typedObj["suffix"].every((e: any) =>
            (e === "SIGNED" ||
                e === "UNSIGNED" ||
                e === "ZEROFILL")
            )) &&
        (typeof typedObj["charset"] === "undefined" ||
            typeof typedObj["charset"] === "string")
    )
}

export function isDataType(obj: unknown): obj is DataType {
    const typedObj = obj as DataType
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isMysqlType(typedObj["dataType"]) as boolean &&
        (typeof typedObj["length"] === "undefined" ||
            typedObj["length"] === null ||
            typeof typedObj["length"] === "number") &&
        (typeof typedObj["parentheses"] === "undefined" ||
            typedObj["parentheses"] === true) &&
        (typeof typedObj["scale"] === "undefined" ||
            typedObj["scale"] === null ||
            typeof typedObj["scale"] === "number") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typedObj["suffix"] === null ||
            Array.isArray(typedObj["suffix"]) &&
            typedObj["suffix"].every((e: any) =>
            (e === "SIGNED" ||
                e === "UNSIGNED" ||
                e === "ZEROFILL")
            )) &&
        (typeof typedObj["expr"] === "undefined" ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isExprList(typedObj["expr"]) as boolean)
    )
}

export function isOnUpdateCurrentTimestamp(obj: unknown): obj is OnUpdateCurrentTimestamp {
    const typedObj = obj as OnUpdateCurrentTimestamp
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "on update" &&
        typeof typedObj["keyword"] === "string" &&
        typeof typedObj["parentheses"] === "boolean" &&
        (typeof typedObj["expr"] === "undefined" ||
            typedObj["expr"] === null ||
            isExprList(typedObj["expr"]) as boolean)
    )
}

export function isLiteralNotNull(obj: unknown): obj is LiteralNotNull {
    const typedObj = obj as LiteralNotNull
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "not null" &&
        typedObj["value"] === "not null"
    )
}

export function isLiteralNull(obj: unknown): obj is LiteralNull {
    const typedObj = obj as LiteralNull
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "null" &&
        (typedObj["value"] === null ||
            typedObj["value"] === "null")
    )
}

export function isColumnConstraint(obj: unknown): obj is ColumnConstraint {
    const typedObj = obj as ColumnConstraint
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["default_val"] !== null &&
            typeof typedObj["default_val"] === "object" ||
            typeof typedObj["default_val"] === "function") &&
        typedObj["default_val"]["type"] === "default" &&
        isIntervalExprValue(typedObj["default_val"]["value"]) as boolean &&
        (isLiteralNotNull(typedObj["nullable"]) as boolean ||
            isLiteralNull(typedObj["nullable"]) as boolean)
    )
}

export function isColumnDefinitionOptList(obj: unknown): obj is ColumnDefinitionOptList {
    const typedObj = obj as ColumnDefinitionOptList
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["nullable"] === "undefined" ||
            isLiteralNotNull(typedObj["nullable"]) as boolean ||
            isLiteralNull(typedObj["nullable"]) as boolean) &&
        (typeof typedObj["default_val"] === "undefined" ||
            (typedObj["default_val"] !== null &&
                typeof typedObj["default_val"] === "object" ||
                typeof typedObj["default_val"] === "function") &&
            typedObj["default_val"]["type"] === "default" &&
            isIntervalExprValue(typedObj["default_val"]["value"]) as boolean) &&
        (typeof typedObj["on_update"] === "undefined" ||
            isOnUpdateCurrentTimestamp(typedObj["on_update"]) as boolean) &&
        (typeof typedObj["auto_increment"] === "undefined" ||
            typedObj["auto_increment"] === "auto_increment") &&
        (typeof typedObj["unique"] === "undefined" ||
            typedObj["unique"] === "unique" ||
            typedObj["unique"] === "unique key") &&
        (typeof typedObj["primary_key"] === "undefined" ||
            typedObj["primary_key"] === "key" ||
            typedObj["primary_key"] === "primary key") &&
        (typeof typedObj["comment"] === "undefined" ||
            isKeywordComment(typedObj["comment"]) as boolean) &&
        (typeof typedObj["collate"] === "undefined" ||
            isCollateExpr(typedObj["collate"]) as boolean) &&
        (typeof typedObj["srid"] === "undefined" ||
            typeof typedObj["srid"] === "number") &&
        (typeof typedObj["column_format"] === "undefined" ||
            (typedObj["column_format"] !== null &&
                typeof typedObj["column_format"] === "object" ||
                typeof typedObj["column_format"] === "function") &&
            typeof typedObj["column_format"]["type"] === "string" &&
            typeof typedObj["column_format"]["value"] === "string") &&
        (typeof typedObj["storage"] === "undefined" ||
            (typedObj["storage"] !== null &&
                typeof typedObj["storage"] === "object" ||
                typeof typedObj["storage"] === "function") &&
            typeof typedObj["storage"]["type"] === "string" &&
            typeof typedObj["storage"]["value"] === "string") &&
        (typeof typedObj["reference_definition"] === "undefined" ||
            isReferenceDefinition(typedObj["reference_definition"]) as boolean) &&
        (typeof typedObj["character_set"] === "undefined" ||
            (typedObj["character_set"] !== null &&
                typeof typedObj["character_set"] === "object" ||
                typeof typedObj["character_set"] === "function") &&
            typedObj["character_set"]["type"] === "CHARACTER SET" &&
            isDefaultValue(typedObj["character_set"]["value"]) as boolean &&
            typedObj["character_set"]["symbol"] === null) &&
        (typeof typedObj["check"] === "undefined" ||
            (typedObj["check"] !== null &&
                typeof typedObj["check"] === "object" ||
                typeof typedObj["check"] === "function") &&
            typedObj["check"]["constraint_type"] === "check" &&
            (typedObj["check"]["keyword"] === null ||
                typedObj["check"]["keyword"] === "constraint") &&
            (typedObj["check"]["constraint"] === null ||
                typeof typedObj["check"]["constraint"] === "string") &&
            Array.isArray(typedObj["check"]["definition"]) &&
            typedObj["check"]["definition"].every((e: any) =>
                isBinary(e) as boolean
            ) &&
            (typedObj["check"]["enforced"] === "" ||
                typedObj["check"]["enforced"] === "enforced" ||
                typedObj["check"]["enforced"] === "not enforced") &&
            typedObj["check"]["resource"] === "constraint") &&
        (typeof typedObj["generated"] === "undefined" ||
            (typedObj["generated"] !== null &&
                typeof typedObj["generated"] === "object" ||
                typeof typedObj["generated"] === "function") &&
            typedObj["generated"]["type"] === "generated" &&
            isIntervalExprValue(typedObj["generated"]["expr"]) as boolean &&
            typeof typedObj["generated"]["value"] === "string" &&
            (typeof typedObj["generated"]["storage_type"] === "undefined" ||
                typedObj["generated"]["storage_type"] === "stored" ||
                typedObj["generated"]["storage_type"] === "virtual"))
    )
}

export function isReferenceDefinition(obj: unknown): obj is ReferenceDefinition {
    const typedObj = obj as ReferenceDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["definition"] === "undefined" ||
            Array.isArray(typedObj["definition"]) &&
            typedObj["definition"].every((e: any) =>
                isColumnRefItem(e) as boolean
            )) &&
        (typeof typedObj["table"] === "undefined" ||
            Array.isArray(typedObj["table"]) &&
            typedObj["table"].every((e: any) =>
                isFrom(e) as boolean
            )) &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "references") &&
        (typeof typedObj["match"] === "undefined" ||
            typedObj["match"] === null ||
            typedObj["match"] === "match full" ||
            typedObj["match"] === "match partial" ||
            typedObj["match"] === "match simple") &&
        Array.isArray(typedObj["on_action"]) &&
        typedObj["on_action"].every((e: any) =>
            isOnReference(e) as boolean
        )
    )
}

export function isOnReference(obj: unknown): obj is OnReference {
    const typedObj = obj as OnReference
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["type"] === "on update" ||
            typedObj["type"] === "on delete") &&
        isReferenceOptionValue(typedObj["value"]) as boolean
    )
}

export function isReferenceOptionValue(obj: unknown): obj is ReferenceOptionValue {
    const typedObj = obj as ReferenceOptionValue
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "origin" &&
        (typedObj["value"] === "set default" ||
            typedObj["value"] === "cascade" ||
            typedObj["value"] === "restrict" ||
            typedObj["value"] === "set null" ||
            typedObj["value"] === "no action")
    )
}

export function isCreateColumnDefinition(obj: unknown): obj is CreateColumnDefinition {
    const typedObj = obj as CreateColumnDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isColumnRefItem(typedObj["column"]) as boolean &&
        isDataType(typedObj["definition"]) as boolean &&
        typedObj["resource"] === "column" &&
        isColumnDefinitionOptList(typedObj) as boolean
    )
}

export function isIndexType(obj: unknown): obj is IndexType {
    const typedObj = obj as IndexType
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["keyword"] === "using" &&
        (typedObj["type"] === "btree" ||
            typedObj["type"] === "hash")
    )
}

export function isIndexOption(obj: unknown): obj is IndexOption {
    const typedObj = obj as IndexOption
    return (
        (isKeywordComment(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "key_block_size" &&
            typeof typedObj["keyword"] === "undefined" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isNumberValue(typedObj["expr"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "using" &&
            (typedObj["type"] === "btree" ||
                typedObj["type"] === "hash") ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["type"] === "visible" ||
                typedObj["type"] === "invisible") &&
            typeof typedObj["keyword"] === "undefined" &&
            typeof typedObj["expr"] === "string")
    )
}

export function isCreateIndexDefinition(obj: unknown): obj is CreateIndexDefinition {
    const typedObj = obj as CreateIndexDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["index"] === null ||
            typeof typedObj["index"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isIndexKeyPart(e) as boolean
        ) &&
        (typedObj["keyword"] === "index" ||
            typedObj["keyword"] === "key") &&
        (typedObj["index_type"] === null ||
            isIndexType(typedObj["index_type"]) as boolean) &&
        typedObj["resource"] === "index" &&
        (typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
            (isKeywordComment(e) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                typeof e["keyword"] === "undefined" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["keyword"] === "using" &&
                (e["type"] === "btree" ||
                    e["type"] === "hash") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["keyword"] === "undefined" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "with parser" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["expr"] === "string")
            ))
    )
}

export function isFulltextSpatialIndexOption(obj: unknown): obj is FulltextSpatialIndexOption {
    const typedObj = obj as FulltextSpatialIndexOption
    return (
        (isKeywordComment(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "key_block_size" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isNumberValue(typedObj["expr"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "with parser" &&
            typeof typedObj["expr"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["type"] === "visible" ||
                typedObj["type"] === "invisible") &&
            typeof typedObj["expr"] === "string")
    )
}

export function isCreateFulltextSpatialIndexDefinition(obj: unknown): obj is CreateFulltextSpatialIndexDefinition {
    const typedObj = obj as CreateFulltextSpatialIndexDefinition
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["index"] === "undefined" ||
            typedObj["index"] === null ||
            typeof typedObj["index"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isIndexKeyPart(e) as boolean
        ) &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "fulltext" ||
            typedObj["keyword"] === "spatial" ||
            typedObj["keyword"] === "fulltext key" ||
            typedObj["keyword"] === "spatial key" ||
            typedObj["keyword"] === "fulltext index" ||
            typedObj["keyword"] === "spatial index") &&
        (typeof typedObj["index_options"] === "undefined" ||
            typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
                isFulltextSpatialIndexOption(e) as boolean
            )) &&
        typedObj["resource"] === "index"
    )
}

export function isConstraintName(obj: unknown): obj is ConstraintName {
    const typedObj = obj as ConstraintName
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["keyword"] === "constraint" &&
        typeof typedObj["constraint"] === "string"
    )
}

export function isCreateConstraintPrimary(obj: unknown): obj is CreateConstraintPrimary {
    const typedObj = obj as CreateConstraintPrimary
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["constraint"] === "undefined" ||
            typedObj["constraint"] === null ||
            typeof typedObj["constraint"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isIndexKeyPart(e) as boolean
        ) &&
        typedObj["constraint_type"] === "primary key" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === null ||
            typedObj["keyword"] === "constraint") &&
        (typeof typedObj["index_type"] === "undefined" ||
            typedObj["index_type"] === null ||
            isIndexType(typedObj["index_type"]) as boolean) &&
        typedObj["resource"] === "constraint" &&
        (typeof typedObj["index_options"] === "undefined" ||
            typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
                isIndexOption(e) as boolean
            ))
    )
}

export function isCreateConstraintUnique(obj: unknown): obj is CreateConstraintUnique {
    const typedObj = obj as CreateConstraintUnique
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["constraint"] === "undefined" ||
            typedObj["constraint"] === null ||
            typeof typedObj["constraint"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isIndexKeyPart(e) as boolean
        ) &&
        (typedObj["constraint_type"] === "unique" ||
            typedObj["constraint_type"] === "unique key" ||
            typedObj["constraint_type"] === "unique index") &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === null ||
            typedObj["keyword"] === "constraint") &&
        (typeof typedObj["index_type"] === "undefined" ||
            typedObj["index_type"] === null ||
            isIndexType(typedObj["index_type"]) as boolean) &&
        (typeof typedObj["index"] === "undefined" ||
            typedObj["index"] === null ||
            typeof typedObj["index"] === "string") &&
        typedObj["resource"] === "constraint" &&
        (typeof typedObj["index_options"] === "undefined" ||
            typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
                isIndexOption(e) as boolean
            ))
    )
}

export function isCreateConstraintForeign(obj: unknown): obj is CreateConstraintForeign {
    const typedObj = obj as CreateConstraintForeign
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["constraint"] === "undefined" ||
            typedObj["constraint"] === null ||
            typeof typedObj["constraint"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isColumnRefItem(e) as boolean
        ) &&
        (typedObj["constraint_type"] === "foreign key" ||
            typedObj["constraint_type"] === "FOREIGN KEY") &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === null ||
            typedObj["keyword"] === "constraint") &&
        (typeof typedObj["index"] === "undefined" ||
            typedObj["index"] === null ||
            typeof typedObj["index"] === "string") &&
        typedObj["resource"] === "constraint" &&
        (typeof typedObj["reference_definition"] === "undefined" ||
            isReferenceDefinition(typedObj["reference_definition"]) as boolean)
    )
}

export function isCreateConstraintCheck(obj: unknown): obj is CreateConstraintCheck {
    const typedObj = obj as CreateConstraintCheck
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typeof typedObj["constraint"] === "undefined" ||
            typedObj["constraint"] === null ||
            typeof typedObj["constraint"] === "string") &&
        Array.isArray(typedObj["definition"]) &&
        typedObj["definition"].every((e: any) =>
            isBinary(e) as boolean
        ) &&
        typedObj["constraint_type"] === "check" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === null ||
            typedObj["keyword"] === "constraint") &&
        typedObj["resource"] === "constraint" &&
        (typeof typedObj["index_type"] === "undefined" ||
            typedObj["index_type"] === null ||
            isIndexType(typedObj["index_type"]) as boolean) &&
        (typeof typedObj["enforced"] === "undefined" ||
            typedObj["enforced"] === "enforced" ||
            typedObj["enforced"] === "not enforced")
    )
}

export function isCreateConstraintDefinition(obj: unknown): obj is CreateConstraintDefinition {
    const typedObj = obj as CreateConstraintDefinition
    return (
        (isCreateConstraintPrimary(typedObj) as boolean ||
            isCreateConstraintUnique(typedObj) as boolean ||
            isCreateConstraintForeign(typedObj) as boolean ||
            isCreateConstraintCheck(typedObj) as boolean)
    )
}

export function isCreateDefinition(obj: unknown): obj is CreateDefinition {
    const typedObj = obj as CreateDefinition
    return (
        (isCreateColumnDefinition(typedObj) as boolean ||
            isCreateIndexDefinition(typedObj) as boolean ||
            isCreateFulltextSpatialIndexDefinition(typedObj) as boolean ||
            isCreateConstraintPrimary(typedObj) as boolean ||
            isCreateConstraintUnique(typedObj) as boolean ||
            isCreateConstraintForeign(typedObj) as boolean ||
            isCreateConstraintCheck(typedObj) as boolean)
    )
}

export function isCreateTable(obj: unknown): obj is CreateTable {
    const typedObj = obj as CreateTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "table" &&
        (typedObj["temporary"] === null ||
            typedObj["temporary"] === "temporary") &&
        Array.isArray(typedObj["table"]) &&
        typedObj["table"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            (e["db"] === null ||
                typeof e["db"] === "string") &&
            typeof e["table"] === "string"
        ) &&
        (typedObj["if_not_exists"] === null ||
            typedObj["if_not_exists"] === "IF NOT EXISTS") &&
        (typeof typedObj["like"] === "undefined" ||
            typedObj["like"] === null ||
            (typedObj["like"] !== null &&
                typeof typedObj["like"] === "object" ||
                typeof typedObj["like"] === "function") &&
            typedObj["like"]["type"] === "like" &&
            Array.isArray(typedObj["like"]["table"]) &&
            typedObj["like"]["table"].every((e: any) =>
                isFrom(e) as boolean
            ) &&
            (typeof typedObj["like"]["parentheses"] === "undefined" ||
                typedObj["like"]["parentheses"] === false ||
                typedObj["like"]["parentheses"] === true)) &&
        (typeof typedObj["ignore_replace"] === "undefined" ||
            typedObj["ignore_replace"] === null ||
            typedObj["ignore_replace"] === "replace" ||
            typedObj["ignore_replace"] === "ignore") &&
        (typeof typedObj["as"] === "undefined" ||
            typedObj["as"] === null ||
            typeof typedObj["as"] === "string") &&
        (typeof typedObj["query_expr"] === "undefined" ||
            typedObj["query_expr"] === null ||
            isSelect(typedObj["query_expr"]) as boolean) &&
        (typeof typedObj["create_definitions"] === "undefined" ||
            typedObj["create_definitions"] === null ||
            Array.isArray(typedObj["create_definitions"]) &&
            typedObj["create_definitions"].every((e: any) =>
                isCreateDefinition(e) as boolean
            )) &&
        (typeof typedObj["table_options"] === "undefined" ||
            typedObj["table_options"] === null ||
            Array.isArray(typedObj["table_options"]) &&
            typedObj["table_options"].every((e: any) =>
                isTableOption(e) as boolean
            )) &&
        (typeof typedObj["partition_by"] === "undefined" ||
            isTablePartitionByHash(typedObj["partition_by"]) as boolean ||
            isTablePartitionByKey(typedObj["partition_by"]) as boolean ||
            isTablePartitionByRange(typedObj["partition_by"]) as boolean ||
            isTablePartitionByList(typedObj["partition_by"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDatabaseOption(obj: unknown): obj is DatabaseOption {
    const typedObj = obj as DatabaseOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["keyword"] === "collate" ||
            typedObj["keyword"] === "charset" ||
            typedObj["keyword"] === "character set" ||
            typedObj["keyword"] === "default charset" ||
            typedObj["keyword"] === "default character set" ||
            typedObj["keyword"] === "default collate") &&
        (typeof typedObj["symbol"] === "undefined" ||
            typedObj["symbol"] === null ||
            typedObj["symbol"] === "=") &&
        isDefaultValue(typedObj["value"]) as boolean
    )
}

export function isCreateDatabase(obj: unknown): obj is CreateDatabase {
    const typedObj = obj as CreateDatabase
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "database" &&
        (typeof typedObj["if_not_exists"] === "undefined" ||
            typedObj["if_not_exists"] === null ||
            typedObj["if_not_exists"] === "IF NOT EXISTS") &&
        (typeof typedObj["database"] === "undefined" ||
            typeof typedObj["database"] === "string" ||
            (typedObj["database"] !== null &&
                typeof typedObj["database"] === "object" ||
                typeof typedObj["database"] === "function") &&
            Array.isArray(typedObj["database"]["schema"]) &&
            typedObj["database"]["schema"].every((e: any) =>
                isNamePart(e) as boolean
            )) &&
        (typeof typedObj["create_definitions"] === "undefined" ||
            typedObj["create_definitions"] === null ||
            Array.isArray(typedObj["create_definitions"]) &&
            typedObj["create_definitions"].every((e: any) =>
                isDatabaseOption(e) as boolean
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCreateSchema(obj: unknown): obj is CreateSchema {
    const typedObj = obj as CreateSchema
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "schema" &&
        (typeof typedObj["if_not_exists"] === "undefined" ||
            typedObj["if_not_exists"] === null ||
            typedObj["if_not_exists"] === "IF NOT EXISTS") &&
        (typeof typedObj["schema"] === "undefined" ||
            (typedObj["schema"] !== null &&
                typeof typedObj["schema"] === "object" ||
                typeof typedObj["schema"] === "function") &&
            Array.isArray(typedObj["schema"]["schema"]) &&
            typedObj["schema"]["schema"].every((e: any) =>
                isNamePart(e) as boolean
            )) &&
        (typeof typedObj["create_definitions"] === "undefined" ||
            typedObj["create_definitions"] === null ||
            Array.isArray(typedObj["create_definitions"]) &&
            typedObj["create_definitions"].every((e: any) =>
                isDatabaseOption(e) as boolean
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCreateIndex(obj: unknown): obj is CreateIndex {
    const typedObj = obj as CreateIndex
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "index" &&
        (typeof typedObj["index_using"] === "undefined" ||
            typedObj["index_using"] === null ||
            (typedObj["index_using"] !== null &&
                typeof typedObj["index_using"] === "object" ||
                typeof typedObj["index_using"] === "function") &&
            typedObj["index_using"]["keyword"] === "using" &&
            (typedObj["index_using"]["type"] === "btree" ||
                typedObj["index_using"]["type"] === "hash")) &&
        typeof typedObj["index"] === "string" &&
        (typeof typedObj["on_kw"] === "undefined" ||
            typedObj["on_kw"] === null ||
            typedObj["on_kw"] === "on") &&
        (typeof typedObj["table"] === "undefined" ||
            (typedObj["table"] !== null &&
                typeof typedObj["table"] === "object" ||
                typeof typedObj["table"] === "function") &&
            (typedObj["table"]["db"] === null ||
                typeof typedObj["table"]["db"] === "string") &&
            typeof typedObj["table"]["table"] === "string") &&
        (typeof typedObj["index_columns"] === "undefined" ||
            typedObj["index_columns"] === null ||
            Array.isArray(typedObj["index_columns"]) &&
            typedObj["index_columns"].every((e: any) =>
                isIndexKeyPart(e) as boolean
            )) &&
        (typeof typedObj["index_type"] === "undefined" ||
            typedObj["index_type"] === null ||
            typedObj["index_type"] === "unique" ||
            typedObj["index_type"] === "fulltext" ||
            typedObj["index_type"] === "spatial") &&
        (typeof typedObj["index_options"] === "undefined" ||
            typedObj["index_options"] === null ||
            Array.isArray(typedObj["index_options"]) &&
            typedObj["index_options"].every((e: any) =>
            (isKeywordComment(e) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                typeof e["keyword"] === "undefined" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["keyword"] === "using" &&
                (e["type"] === "btree" ||
                    e["type"] === "hash") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["keyword"] === "undefined" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "key_block_size" &&
                (typeof e["symbol"] === "undefined" ||
                    e["symbol"] === null ||
                    e["symbol"] === "=") &&
                isNumberValue(e["expr"]) as boolean ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "with parser" &&
                typeof e["expr"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["type"] === "visible" ||
                    e["type"] === "invisible") &&
                typeof e["expr"] === "string")
            )) &&
        (typeof typedObj["algorithm_option"] === "undefined" ||
            typedObj["algorithm_option"] === null ||
            (typedObj["algorithm_option"] !== null &&
                typeof typedObj["algorithm_option"] === "object" ||
                typeof typedObj["algorithm_option"] === "function") &&
            typedObj["algorithm_option"]["type"] === "alter" &&
            typedObj["algorithm_option"]["keyword"] === "algorithm" &&
            typedObj["algorithm_option"]["resource"] === "algorithm" &&
            (typedObj["algorithm_option"]["symbol"] === null ||
                typedObj["algorithm_option"]["symbol"] === "=") &&
            typeof typedObj["algorithm_option"]["algorithm"] === "string") &&
        (typeof typedObj["lock_option"] === "undefined" ||
            typedObj["lock_option"] === null ||
            (typedObj["lock_option"] !== null &&
                typeof typedObj["lock_option"] === "object" ||
                typeof typedObj["lock_option"] === "function") &&
            typedObj["lock_option"]["type"] === "alter" &&
            typedObj["lock_option"]["keyword"] === "lock" &&
            typedObj["lock_option"]["resource"] === "lock" &&
            (typedObj["lock_option"]["symbol"] === null ||
                typedObj["lock_option"]["symbol"] === "=") &&
            typeof typedObj["lock_option"]["lock"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCreateView(obj: unknown): obj is CreateView {
    const typedObj = obj as CreateView
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "view" &&
        (typedObj["replace"] === null ||
            typedObj["replace"] === "or replace") &&
        (typedObj["algorithm"] === null ||
            typedObj["algorithm"] === "MERGE" ||
            typedObj["algorithm"] === "UNDEFINED" ||
            typedObj["algorithm"] === "TEMPTABLE") &&
        (typedObj["definer"] === null ||
            isBinary(typedObj["definer"]) as boolean) &&
        (typedObj["sql_security"] === null ||
            typedObj["sql_security"] === "DEFINER" ||
            typedObj["sql_security"] === "INVOKER") &&
        (typedObj["view"] !== null &&
            typeof typedObj["view"] === "object" ||
            typeof typedObj["view"] === "function") &&
        (typedObj["view"]["db"] === null ||
            typeof typedObj["view"]["db"] === "string") &&
        typeof typedObj["view"]["view"] === "string" &&
        (typedObj["columns"] === null ||
            Array.isArray(typedObj["columns"]) &&
            typedObj["columns"].every((e: any) =>
                typeof e === "string"
            )) &&
        isSelect(typedObj["select"]) as boolean &&
        (typedObj["with"] === null ||
            typedObj["with"] === "with check option" ||
            typedObj["with"] === "with cascaded check option" ||
            typedObj["with"] === "with local check option") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCreateTrigger(obj: unknown): obj is CreateTrigger {
    const typedObj = obj as CreateTrigger
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "trigger" &&
        (typedObj["definer"] === null ||
            isBinary(typedObj["definer"]) as boolean) &&
        (typedObj["trigger"] !== null &&
            typeof typedObj["trigger"] === "object" ||
            typeof typedObj["trigger"] === "function") &&
        (typedObj["trigger"]["db"] === null ||
            typeof typedObj["trigger"]["db"] === "string") &&
        typeof typedObj["trigger"]["table"] === "string" &&
        typeof typedObj["time"] === "string" &&
        Array.isArray(typedObj["events"]) &&
        typedObj["events"].every((e: any) =>
            isTriggerEvent(e) as boolean
        ) &&
        (typedObj["table"] !== null &&
            typeof typedObj["table"] === "object" ||
            typeof typedObj["table"] === "function") &&
        (typedObj["table"]["db"] === null ||
            typeof typedObj["table"]["db"] === "string") &&
        typeof typedObj["table"]["table"] === "string" &&
        (typedObj["for_each"] !== null &&
            typeof typedObj["for_each"] === "object" ||
            typeof typedObj["for_each"] === "function") &&
        typedObj["for_each"]["keyword"] === "for each" &&
        typedObj["for_each"]["args"] === "row" &&
        (typedObj["order"] === null ||
            (typedObj["order"] !== null &&
                typeof typedObj["order"] === "object" ||
                typeof typedObj["order"] === "function") &&
            (typedObj["order"]["keyword"] === "FOLLOWS" ||
                typedObj["order"]["keyword"] === "PRECEDES") &&
            typeof typedObj["order"]["trigger"] === "string") &&
        (typedObj["execute"] !== null &&
            typeof typedObj["execute"] === "object" ||
            typeof typedObj["execute"] === "function") &&
        typedObj["execute"]["type"] === "set" &&
        Array.isArray(typedObj["execute"]["expr"]) &&
        typedObj["execute"]["expr"].every((e: any) =>
            isSetList(e) as boolean
        ) &&
        (typedObj["if_not_exists"] === null ||
            typeof typedObj["if_not_exists"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isAlterUser(obj: unknown): obj is AlterUser {
    const typedObj = obj as AlterUser
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "alter" &&
        typedObj["keyword"] === "user" &&
        (typeof typedObj["if_exists"] === "undefined" ||
            typedObj["if_exists"] === null ||
            typedObj["if_exists"] === "if exists") &&
        Array.isArray(typedObj["user"]) &&
        typedObj["user"].every((e: any) =>
            isAlterUserAuthOption(e) as boolean
        ) &&
        (typeof typedObj["default_role"] === "undefined" ||
            typedObj["default_role"] === null ||
            (typedObj["default_role"] !== null &&
                typeof typedObj["default_role"] === "object" ||
                typeof typedObj["default_role"] === "function") &&
            typeof typedObj["default_role"]["keyword"] === "string" &&
            Array.isArray(typedObj["default_role"]["value"]) &&
            typedObj["default_role"]["value"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                isStringValue(e["name"]) as boolean &&
                (e["host"] === null ||
                    isStringValue(e["host"]) as boolean)
            )) &&
        (typeof typedObj["require"] === "undefined" ||
            typedObj["require"] === null ||
            isRequireOption(typedObj["require"]) as boolean) &&
        (typeof typedObj["resource_options"] === "undefined" ||
            typedObj["resource_options"] === null ||
            isResourceOption(typedObj["resource_options"]) as boolean) &&
        (typeof typedObj["password_options"] === "undefined" ||
            typedObj["password_options"] === null ||
            Array.isArray(typedObj["password_options"]) &&
            typedObj["password_options"].every((e: any) =>
                isPasswordOption(e) as boolean
            )) &&
        (typeof typedObj["lock_option"] === "undefined" ||
            typedObj["lock_option"] === null ||
            (typedObj["lock_option"] !== null &&
                typeof typedObj["lock_option"] === "object" ||
                typeof typedObj["lock_option"] === "function") &&
            typedObj["lock_option"]["type"] === "origin" &&
            (typedObj["lock_option"]["value"] === "lock" ||
                typedObj["lock_option"]["value"] === "unlock") &&
            typedObj["lock_option"]["prefix"] === "account") &&
        (typeof typedObj["comment"] === "undefined" ||
            typedObj["comment"] === null ||
            isKeywordComment(typedObj["comment"]) as boolean) &&
        (typeof typedObj["attribute"] === "undefined" ||
            typedObj["attribute"] === null ||
            isStringValue(typedObj["attribute"]) as boolean &&
            (typedObj["attribute"] !== null &&
                typeof typedObj["attribute"] === "object" ||
                typeof typedObj["attribute"] === "function") &&
            (typeof typedObj["attribute"]["prefix"] === "undefined" ||
                typeof typedObj["attribute"]["prefix"] === "string")) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isAlterUserAuthOption(obj: unknown): obj is AlterUserAuthOption {
    const typedObj = obj as AlterUserAuthOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["user"] !== null &&
            typeof typedObj["user"] === "object" ||
            typeof typedObj["user"] === "function") &&
        isStringValue(typedObj["user"]["name"]) as boolean &&
        isStringValue(typedObj["user"]["host"]) as boolean &&
        (typeof typedObj["auth_option"] === "undefined" ||
            typedObj["auth_option"] === null ||
            isAlterUserAuth(typedObj["auth_option"]) as boolean)
    )
}

export function isAlterUserAuth(obj: unknown): obj is AlterUserAuth {
    const typedObj = obj as AlterUserAuth
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["keyword"] === "string" &&
        (typeof typedObj["auth_plugin"] === "undefined" ||
            typedObj["auth_plugin"] === null ||
            typeof typedObj["auth_plugin"] === "string") &&
        (isStringValue(typedObj["value"]) as boolean &&
            (typedObj["value"] !== null &&
                typeof typedObj["value"] === "object" ||
                typeof typedObj["value"] === "function") &&
            (typeof typedObj["value"]["prefix"] === "undefined" ||
                typeof typedObj["value"]["prefix"] === "string") ||
            isOriginValue(typedObj["value"]) as boolean &&
            (typedObj["value"] !== null &&
                typeof typedObj["value"] === "object" ||
                typeof typedObj["value"] === "function") &&
            (typeof typedObj["value"]["prefix"] === "undefined" ||
                typeof typedObj["value"]["prefix"] === "string")) &&
        (typeof typedObj["replace"] === "undefined" ||
            typedObj["replace"] === null ||
            isStringValue(typedObj["replace"]) as boolean) &&
        (typeof typedObj["retain_current_password"] === "undefined" ||
            typedObj["retain_current_password"] === null ||
            (typedObj["retain_current_password"] !== null &&
                typeof typedObj["retain_current_password"] === "object" ||
                typeof typedObj["retain_current_password"] === "function") &&
            typedObj["retain_current_password"]["type"] === "origin" &&
            typedObj["retain_current_password"]["value"] === "retain current password")
    )
}

export function isCreateUser(obj: unknown): obj is CreateUser {
    const typedObj = obj as CreateUser
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "create" &&
        typedObj["keyword"] === "user" &&
        (typeof typedObj["if_not_exists"] === "undefined" ||
            typedObj["if_not_exists"] === null ||
            typedObj["if_not_exists"] === "IF NOT EXISTS") &&
        (typeof typedObj["user"] === "undefined" ||
            typedObj["user"] === null ||
            Array.isArray(typedObj["user"]) &&
            typedObj["user"].every((e: any) =>
                isUserAuthOption(e) as boolean
            )) &&
        (typeof typedObj["default_role"] === "undefined" ||
            typedObj["default_role"] === null ||
            (typedObj["default_role"] !== null &&
                typeof typedObj["default_role"] === "object" ||
                typeof typedObj["default_role"] === "function") &&
            typeof typedObj["default_role"]["keyword"] === "string" &&
            Array.isArray(typedObj["default_role"]["value"]) &&
            typedObj["default_role"]["value"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                isStringValue(e["name"]) as boolean &&
                (e["host"] === null ||
                    isStringValue(e["host"]) as boolean)
            )) &&
        (typeof typedObj["require"] === "undefined" ||
            typedObj["require"] === null ||
            isRequireOption(typedObj["require"]) as boolean) &&
        (typeof typedObj["resource_options"] === "undefined" ||
            typedObj["resource_options"] === null ||
            isResourceOption(typedObj["resource_options"]) as boolean) &&
        (typeof typedObj["password_options"] === "undefined" ||
            typedObj["password_options"] === null ||
            Array.isArray(typedObj["password_options"]) &&
            typedObj["password_options"].every((e: any) =>
                isPasswordOption(e) as boolean
            )) &&
        (typeof typedObj["lock_option_user"] === "undefined" ||
            typedObj["lock_option_user"] === null ||
            typedObj["lock_option_user"] === "account lock" ||
            typedObj["lock_option_user"] === "account unlock") &&
        (typeof typedObj["comment_user"] === "undefined" ||
            typedObj["comment_user"] === null ||
            typeof typedObj["comment_user"] === "string") &&
        (typeof typedObj["attribute"] === "undefined" ||
            typedObj["attribute"] === null ||
            isStringValue(typedObj["attribute"]) as boolean &&
            (typedObj["attribute"] !== null &&
                typeof typedObj["attribute"] === "object" ||
                typeof typedObj["attribute"] === "function") &&
            (typeof typedObj["attribute"]["prefix"] === "undefined" ||
                typeof typedObj["attribute"]["prefix"] === "string")) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCreate(obj: unknown): obj is Create {
    const typedObj = obj as Create
    return (
        (isCreateTable(typedObj) as boolean ||
            isCreateDatabase(typedObj) as boolean ||
            isCreateSchema(typedObj) as boolean ||
            isCreateIndex(typedObj) as boolean ||
            isCreateView(typedObj) as boolean ||
            isCreateTrigger(typedObj) as boolean ||
            isCreateUser(typedObj) as boolean)
    )
}

export function isTriggerEvent(obj: unknown): obj is TriggerEvent {
    const typedObj = obj as TriggerEvent
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["keyword"] === "insert" ||
            typedObj["keyword"] === "update" ||
            typedObj["keyword"] === "delete") &&
        (typeof typedObj["args"] === "undefined" ||
            Array.isArray(typedObj["args"]) &&
            typedObj["args"].every((e: any) =>
                isColumnRefItem(e) as boolean
            ))
    )
}

export function isUserAuthOption(obj: unknown): obj is UserAuthOption {
    const typedObj = obj as UserAuthOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["user"] !== null &&
            typeof typedObj["user"] === "object" ||
            typeof typedObj["user"] === "function") &&
        isStringValue(typedObj["user"]["name"]) as boolean &&
        isStringValue(typedObj["user"]["host"]) as boolean &&
        (typeof typedObj["auth_option"] === "undefined" ||
            typedObj["auth_option"] === null ||
            (typedObj["auth_option"] !== null &&
                typeof typedObj["auth_option"] === "object" ||
                typeof typedObj["auth_option"] === "function") &&
            typeof typedObj["auth_option"]["keyword"] === "string" &&
            (typeof typedObj["auth_option"]["auth_plugin"] === "undefined" ||
                typedObj["auth_option"]["auth_plugin"] === null ||
                typeof typedObj["auth_option"]["auth_plugin"] === "string") &&
            (isStringValue(typedObj["auth_option"]["value"]) as boolean &&
                (typedObj["auth_option"]["value"] !== null &&
                    typeof typedObj["auth_option"]["value"] === "object" ||
                    typeof typedObj["auth_option"]["value"] === "function") &&
                (typeof typedObj["auth_option"]["value"]["prefix"] === "undefined" ||
                    typeof typedObj["auth_option"]["value"]["prefix"] === "string") ||
                isOriginValue(typedObj["auth_option"]["value"]) as boolean &&
                (typedObj["auth_option"]["value"] !== null &&
                    typeof typedObj["auth_option"]["value"] === "object" ||
                    typeof typedObj["auth_option"]["value"] === "function") &&
                (typeof typedObj["auth_option"]["value"]["prefix"] === "undefined" ||
                    typeof typedObj["auth_option"]["value"]["prefix"] === "string")))
    )
}

export function isRequireTlsString(obj: unknown): obj is RequireTlsString {
    const typedObj = obj as RequireTlsString
    return (
        isStringValue(typedObj) as boolean &&
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["prefix"] === "cipher" ||
            typedObj["prefix"] === "issuer" ||
            typedObj["prefix"] === "subject")
    )
}

export function isRequireTlsList(obj: unknown): obj is RequireTlsList {
    const typedObj = obj as RequireTlsList
    return (
        (isRequireTlsString(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "binary_expr" &&
            typedObj["operator"] === "AND" &&
            isRequireTlsList(typedObj["left"]) as boolean &&
            isRequireTlsString(typedObj["right"]) as boolean &&
            (typeof typedObj["parentheses"] === "undefined" ||
                typedObj["parentheses"] === false ||
                typedObj["parentheses"] === true))
    )
}

export function isRequireTlsOrigin(obj: unknown): obj is RequireTlsOrigin {
    const typedObj = obj as RequireTlsOrigin
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "origin" &&
        (typedObj["value"] === "NONE" ||
            typedObj["value"] === "SSL" ||
            typedObj["value"] === "X509")
    )
}

export function isRequireOption(obj: unknown): obj is RequireOption {
    const typedObj = obj as RequireOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["keyword"] === "require" &&
        (isRequireTlsString(typedObj["value"]) as boolean ||
            (typedObj["value"] !== null &&
                typeof typedObj["value"] === "object" ||
                typeof typedObj["value"] === "function") &&
            typedObj["value"]["type"] === "binary_expr" &&
            typedObj["value"]["operator"] === "AND" &&
            isRequireTlsList(typedObj["value"]["left"]) as boolean &&
            isRequireTlsString(typedObj["value"]["right"]) as boolean &&
            (typeof typedObj["value"]["parentheses"] === "undefined" ||
                typedObj["value"]["parentheses"] === false ||
                typedObj["value"]["parentheses"] === true) ||
            isRequireTlsOrigin(typedObj["value"]) as boolean)
    )
}

export function isResourceOption(obj: unknown): obj is ResourceOption {
    const typedObj = obj as ResourceOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["keyword"] === "with" &&
        Array.isArray(typedObj["value"]) &&
        typedObj["value"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            typeof e["type"] === "string" &&
            typeof e["value"] === "number" &&
            typeof e["prefix"] === "string"
        )
    )
}

export function isPasswordOption(obj: unknown): obj is PasswordOption {
    const typedObj = obj as PasswordOption
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["keyword"] === "password expire" ||
            typedObj["keyword"] === "password history" ||
            typedObj["keyword"] === "password reuse interval" ||
            typedObj["keyword"] === "password reuse" ||
            typedObj["keyword"] === "password require current" ||
            typedObj["keyword"] === "failed_login_attempts" ||
            typedObj["keyword"] === "password_lock_time") &&
        (typedObj["value"] === null ||
            isOriginValue(typedObj["value"]) as boolean ||
            isNumberValue(typedObj["value"]) as boolean ||
            isInterval(typedObj["value"]) as boolean)
    )
}

export function isTableOption(obj: unknown): obj is TableOption {
    const typedObj = obj as TableOption
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["keyword"] === "engine" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "auto_increment" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "avg_row_length" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "key_block_size" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "max_rows" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "min_rows" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "stats_sample_pages" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "number" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "stats_persistent" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsPersistentValue(typedObj["value"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "stats_auto_recalc" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isStatsAutoRecalcValue(typedObj["value"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "pack_keys" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isPackKeysValue(typedObj["value"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "checksum" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "delay_key_write" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "comment" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "compression" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "connection" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "data directory" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "index directory" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "engine_attribute" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "secondary_engine_attribute" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "row_format" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["keyword"] === "encryption" &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            typeof typedObj["value"] === "string" ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["keyword"] === "charset" ||
                typedObj["keyword"] === "character set" ||
                typedObj["keyword"] === "default charset" ||
                typedObj["keyword"] === "default character set") &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isTableCharsetValue(typedObj["value"]) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["keyword"] === "collate" ||
                typedObj["keyword"] === "default collate") &&
            (typeof typedObj["symbol"] === "undefined" ||
                typedObj["symbol"] === null ||
                typedObj["symbol"] === "=") &&
            isTableCharsetValue(typedObj["value"]) as boolean)
    )
}

export function isTableCharsetValue(obj: unknown): obj is TableCharsetValue {
    const typedObj = obj as TableCharsetValue
    return (
        (isDefaultValue(typedObj) as boolean ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            (typedObj["type"] === "backticks_quote_string" ||
                typedObj["type"] === "single_quote_string" ||
                typedObj["type"] === "double_quote_string") &&
            typeof typedObj["value"] === "string")
    )
}

export function isDropTable(obj: unknown): obj is DropTable {
    const typedObj = obj as DropTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "drop" &&
        typedObj["keyword"] === "table" &&
        Array.isArray(typedObj["name"]) &&
        typedObj["name"].every((e: any) =>
        (isBaseFrom(e) as boolean ||
            isJoin(e) as boolean ||
            isTableExpr(e) as boolean ||
            isJoinGroup(e) as boolean ||
            isOdbcOuterJoinGroup(e) as boolean ||
            isDual(e) as boolean ||
            isVar(e) as boolean)
        ) &&
        (typedObj["prefix"] === null ||
            typedObj["prefix"] === "if exists") &&
        (typeof typedObj["temporary"] === "undefined" ||
            typedObj["temporary"] === null ||
            typedObj["temporary"] === "temporary") &&
        (typeof typedObj["suffix"] === "undefined" ||
            Array.isArray(typedObj["suffix"]) &&
            typedObj["suffix"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "origin" &&
                (e["value"] === "cascade" ||
                    e["value"] === "restrict")
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDropDatabase(obj: unknown): obj is DropDatabase {
    const typedObj = obj as DropDatabase
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "drop" &&
        (typedObj["keyword"] === "schema" ||
            typedObj["keyword"] === "database") &&
        typeof typedObj["name"] === "string" &&
        (typedObj["prefix"] === null ||
            typedObj["prefix"] === "if exists") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDropView(obj: unknown): obj is DropView {
    const typedObj = obj as DropView
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "drop" &&
        typedObj["keyword"] === "view" &&
        Array.isArray(typedObj["name"]) &&
        typedObj["name"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typedObj["prefix"] === null ||
            typedObj["prefix"] === "if exists") &&
        (typedObj["options"] === null ||
            Array.isArray(typedObj["options"]) &&
            typedObj["options"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "origin" &&
                (e["value"] === "cascade" ||
                    e["value"] === "restrict")
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDropIndex(obj: unknown): obj is DropIndex {
    const typedObj = obj as DropIndex
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "drop" &&
        typedObj["keyword"] === "index" &&
        isColumnRefItem(typedObj["name"]) as boolean &&
        (typedObj["table"] !== null &&
            typeof typedObj["table"] === "object" ||
            typeof typedObj["table"] === "function") &&
        (typedObj["table"]["db"] === null ||
            typeof typedObj["table"]["db"] === "string") &&
        typeof typedObj["table"]["table"] === "string" &&
        (typedObj["options"] === null ||
            Array.isArray(typedObj["options"]) &&
            typedObj["options"].every((e: any) =>
            ((e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
                e["type"] === "origin" &&
                (e["value"] === "cascade" ||
                    e["value"] === "restrict") ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "alter" &&
                e["keyword"] === "algorithm" &&
                e["resource"] === "algorithm" &&
                e["symbol"] === "=" &&
                typeof e["algorithm"] === "string" ||
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                e["type"] === "alter" &&
                e["keyword"] === "lock" &&
                e["resource"] === "lock" &&
                e["symbol"] === "=" &&
                typeof e["lock"] === "string")
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDropTrigger(obj: unknown): obj is DropTrigger {
    const typedObj = obj as DropTrigger
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "drop" &&
        typedObj["keyword"] === "trigger" &&
        Array.isArray(typedObj["name"]) &&
        typedObj["name"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            (e["schema"] === null ||
                typeof e["schema"] === "string") &&
            typeof e["trigger"] === "string"
        ) &&
        (typedObj["prefix"] === null ||
            typedObj["prefix"] === "if exists") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isDrop(obj: unknown): obj is Drop {
    const typedObj = obj as Drop
    return (
        (isDropTable(typedObj) as boolean ||
            isDropDatabase(typedObj) as boolean ||
            isDropView(typedObj) as boolean ||
            isDropIndex(typedObj) as boolean ||
            isDropTrigger(typedObj) as boolean)
    )
}

export function isShowLogs(obj: unknown): obj is ShowLogs {
    const typedObj = obj as ShowLogs
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "binary" &&
        typedObj["suffix"] === "logs" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowStatus(obj: unknown): obj is ShowStatus {
    const typedObj = obj as ShowStatus
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "binary" ||
            typedObj["keyword"] === "replica") &&
        typedObj["suffix"] === "status" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowFilter(obj: unknown): obj is ShowFilter {
    const typedObj = obj as ShowFilter
    return (
        (isNestedQueryAst(typedObj) as boolean ||
            isStringValueExpr(typedObj) as boolean ||
            isNumberValueExpr(typedObj) as boolean ||
            isBoolValueExpr(typedObj) as boolean ||
            isNullValueExpr(typedObj) as boolean ||
            isColumnRefItem(typedObj) as boolean ||
            isVar(typedObj) as boolean ||
            isFunction(typedObj) as boolean ||
            isCase(typedObj) as boolean ||
            isAggrFunc(typedObj) as boolean ||
            isBinary(typedObj) as boolean ||
            isUnary(typedObj) as boolean ||
            isCast(typedObj) as boolean ||
            isExtractFunc(typedObj) as boolean ||
            isAssign(typedObj) as boolean ||
            isFulltextSearch(typedObj) as boolean ||
            isParamMarker(typedObj) as boolean ||
            isShowLike(typedObj) as boolean)
    )
}

export function isShowLike(obj: unknown): obj is ShowLike {
    const typedObj = obj as ShowLike
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (typedObj["op"] === "LIKE" ||
            typedObj["op"] === "NOT LIKE") &&
        isIntervalExprValue(typedObj["right"]) as boolean
    )
}

export function isShowTables(obj: unknown): obj is ShowTables {
    const typedObj = obj as ShowTables
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "tables" ||
            typedObj["keyword"] === "table status") &&
        (typeof typedObj["full"] === "undefined" ||
            typedObj["full"] === "full") &&
        (typeof typedObj["from"] === "undefined" ||
            typeof typedObj["from"] === "string") &&
        (typeof typedObj["expr"] === "undefined" ||
            typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isShowLike(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowVariables(obj: unknown): obj is ShowVariables {
    const typedObj = obj as ShowVariables
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "variables" &&
        (typeof typedObj["scope"] === "undefined" ||
            typedObj["scope"] === "global" ||
            typedObj["scope"] === "session") &&
        (typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isShowLike(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowSimple(obj: unknown): obj is ShowSimple {
    const typedObj = obj as ShowSimple
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "status" ||
            typedObj["keyword"] === "triggers" ||
            typedObj["keyword"] === "processlist" ||
            typedObj["keyword"] === "profiles" ||
            typedObj["keyword"] === "replicas") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowProfile(obj: unknown): obj is ShowProfile {
    const typedObj = obj as ShowProfile
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "profile" &&
        (typedObj["types"] === null ||
            Array.isArray(typedObj["types"]) &&
            typedObj["types"].every((e: any) =>
            (e === "all" ||
                e === "block io" ||
                e === "context switches" ||
                e === "cpu" ||
                e === "ipc" ||
                e === "memory" ||
                e === "page faults" ||
                e === "source" ||
                e === "swaps")
            )) &&
        (typedObj["query"] === null ||
            (typedObj["query"] !== null &&
                typeof typedObj["query"] === "object" ||
                typeof typedObj["query"] === "function") &&
            typedObj["query"]["keyword"] === "query" &&
            typeof typedObj["query"]["value"] === "number") &&
        (typedObj["limit"] === null ||
            isLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowWarningsErrors(obj: unknown): obj is ShowWarningsErrors {
    const typedObj = obj as ShowWarningsErrors
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "warnings" ||
            typedObj["keyword"] === "errors") &&
        (typedObj["limit"] === null ||
            isLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowProcedureFunctionStatus(obj: unknown): obj is ShowProcedureFunctionStatus {
    const typedObj = obj as ShowProcedureFunctionStatus
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "function" ||
            typedObj["keyword"] === "procedure") &&
        typedObj["suffix"] === "status" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowBinlogEvents(obj: unknown): obj is ShowBinlogEvents {
    const typedObj = obj as ShowBinlogEvents
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "binlog" &&
        typedObj["suffix"] === "events" &&
        (typedObj["in"] === null ||
            (typedObj["in"] !== null &&
                typeof typedObj["in"] === "object" ||
                typeof typedObj["in"] === "function") &&
            typedObj["in"]["op"] === "IN" &&
            isIntervalExprValue(typedObj["in"]["right"]) as boolean) &&
        (typedObj["from"] === null ||
            isNumberValue(typedObj["from"]) as boolean ||
            (typedObj["from"] !== null &&
                typeof typedObj["from"] === "object" ||
                typeof typedObj["from"] === "function") &&
            typedObj["from"]["type"] === "bigint" &&
            typeof typedObj["from"]["value"] === "string") &&
        (typedObj["limit"] === null ||
            isLimit(typedObj["limit"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCharacterSet(obj: unknown): obj is ShowCharacterSet {
    const typedObj = obj as ShowCharacterSet
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "charset" ||
            typedObj["keyword"] === "character") &&
        (typeof typedObj["suffix"] === "undefined" ||
            typedObj["suffix"] === "set") &&
        (typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isShowLike(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCollationDatabases(obj: unknown): obj is ShowCollationDatabases {
    const typedObj = obj as ShowCollationDatabases
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "collation" ||
            typedObj["keyword"] === "databases" ||
            typedObj["keyword"] === "schemas") &&
        (typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isShowLike(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowColumnsIndexes(obj: unknown): obj is ShowColumnsIndexes {
    const typedObj = obj as ShowColumnsIndexes
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        (typedObj["keyword"] === "index" ||
            typedObj["keyword"] === "columns" ||
            typedObj["keyword"] === "indexes") &&
        (typeof typedObj["full"] === "undefined" ||
            typedObj["full"] === "full") &&
        Array.isArray(typedObj["from"]) &&
        typedObj["from"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typeof typedObj["expr"] === "undefined" ||
            typedObj["expr"] === null ||
            isNestedQueryAst(typedObj["expr"]) as boolean ||
            isStringValueExpr(typedObj["expr"]) as boolean ||
            isNumberValueExpr(typedObj["expr"]) as boolean ||
            isBoolValueExpr(typedObj["expr"]) as boolean ||
            isNullValueExpr(typedObj["expr"]) as boolean ||
            isColumnRefItem(typedObj["expr"]) as boolean ||
            isVar(typedObj["expr"]) as boolean ||
            isFunction(typedObj["expr"]) as boolean ||
            isCase(typedObj["expr"]) as boolean ||
            isAggrFunc(typedObj["expr"]) as boolean ||
            isBinary(typedObj["expr"]) as boolean ||
            isUnary(typedObj["expr"]) as boolean ||
            isCast(typedObj["expr"]) as boolean ||
            isExtractFunc(typedObj["expr"]) as boolean ||
            isAssign(typedObj["expr"]) as boolean ||
            isFulltextSearch(typedObj["expr"]) as boolean ||
            isParamMarker(typedObj["expr"]) as boolean ||
            isShowLike(typedObj["expr"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateTable(obj: unknown): obj is ShowCreateTable {
    const typedObj = obj as ShowCreateTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        typedObj["suffix"] === "table" &&
        (typedObj["table"] !== null &&
            typeof typedObj["table"] === "object" ||
            typeof typedObj["table"] === "function") &&
        (typedObj["table"]["db"] === null ||
            typeof typedObj["table"]["db"] === "string") &&
        typeof typedObj["table"]["table"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateView(obj: unknown): obj is ShowCreateView {
    const typedObj = obj as ShowCreateView
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        typedObj["suffix"] === "view" &&
        (typedObj["view"] !== null &&
            typeof typedObj["view"] === "object" ||
            typeof typedObj["view"] === "function") &&
        (typedObj["view"]["db"] === null ||
            typeof typedObj["view"]["db"] === "string") &&
        typeof typedObj["view"]["table"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateEvent(obj: unknown): obj is ShowCreateEvent {
    const typedObj = obj as ShowCreateEvent
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        typedObj["suffix"] === "event" &&
        (typedObj["event"] !== null &&
            typeof typedObj["event"] === "object" ||
            typeof typedObj["event"] === "function") &&
        (typedObj["event"]["db"] === null ||
            typeof typedObj["event"]["db"] === "string") &&
        typeof typedObj["event"]["table"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateTrigger(obj: unknown): obj is ShowCreateTrigger {
    const typedObj = obj as ShowCreateTrigger
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        typedObj["suffix"] === "trigger" &&
        (typedObj["trigger"] !== null &&
            typeof typedObj["trigger"] === "object" ||
            typeof typedObj["trigger"] === "function") &&
        (typedObj["trigger"]["db"] === null ||
            typeof typedObj["trigger"]["db"] === "string") &&
        typeof typedObj["trigger"]["table"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateProcedure(obj: unknown): obj is ShowCreateProcedure {
    const typedObj = obj as ShowCreateProcedure
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        typedObj["suffix"] === "procedure" &&
        (typedObj["procedure"] !== null &&
            typeof typedObj["procedure"] === "object" ||
            typeof typedObj["procedure"] === "function") &&
        (typedObj["procedure"]["db"] === null ||
            typeof typedObj["procedure"]["db"] === "string") &&
        typeof typedObj["procedure"]["table"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowCreateDatabase(obj: unknown): obj is ShowCreateDatabase {
    const typedObj = obj as ShowCreateDatabase
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "create" &&
        (typedObj["suffix"] === "schema" ||
            typedObj["suffix"] === "database") &&
        (typeof typedObj["if_not_exists"] === "undefined" ||
            typedObj["if_not_exists"] === "IF NOT EXISTS") &&
        typeof typedObj["database"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShowGrants(obj: unknown): obj is ShowGrants {
    const typedObj = obj as ShowGrants
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "show" &&
        typedObj["keyword"] === "grants" &&
        (typedObj["for"] === null ||
            (typedObj["for"] !== null &&
                typeof typedObj["for"] === "object" ||
                typeof typedObj["for"] === "function") &&
            (typedObj["for"]["user"] === null ||
                typeof typedObj["for"]["user"] === "string") &&
            (typedObj["for"]["host"] === null ||
                typeof typedObj["for"]["host"] === "string") &&
            (typedObj["for"]["role_list"] === null ||
                Array.isArray(typedObj["for"]["role_list"]) &&
                typedObj["for"]["role_list"].every((e: any) =>
                    typeof e === "string"
                )) &&
            (typeof typedObj["for"]["current_user"] === "undefined" ||
                typedObj["for"]["current_user"] === false ||
                typedObj["for"]["current_user"] === true) &&
            (typeof typedObj["for"]["current_user_parentheses"] === "undefined" ||
                typedObj["for"]["current_user_parentheses"] === false ||
                typedObj["for"]["current_user_parentheses"] === true)) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isShow(obj: unknown): obj is Show {
    const typedObj = obj as Show
    return (
        (isShowLogs(typedObj) as boolean ||
            isShowStatus(typedObj) as boolean ||
            isShowTables(typedObj) as boolean ||
            isShowVariables(typedObj) as boolean ||
            isShowSimple(typedObj) as boolean ||
            isShowProfile(typedObj) as boolean ||
            isShowWarningsErrors(typedObj) as boolean ||
            isShowProcedureFunctionStatus(typedObj) as boolean ||
            isShowBinlogEvents(typedObj) as boolean ||
            isShowCharacterSet(typedObj) as boolean ||
            isShowCollationDatabases(typedObj) as boolean ||
            isShowColumnsIndexes(typedObj) as boolean ||
            isShowCreateTable(typedObj) as boolean ||
            isShowCreateView(typedObj) as boolean ||
            isShowCreateEvent(typedObj) as boolean ||
            isShowCreateTrigger(typedObj) as boolean ||
            isShowCreateProcedure(typedObj) as boolean ||
            isShowCreateDatabase(typedObj) as boolean ||
            isShowGrants(typedObj) as boolean)
    )
}

export function isDesc(obj: unknown): obj is Desc {
    const typedObj = obj as Desc
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "desc" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === "explain") &&
        typeof typedObj["table"] === "string" &&
        (typeof typedObj["column"] === "undefined" ||
            typedObj["column"] === null ||
            typeof typedObj["column"] === "string" ||
            isStringValue(typedObj["column"]) as boolean ||
            isColumnRefItem(typedObj["column"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isExplain(obj: unknown): obj is Explain {
    const typedObj = obj as Explain
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "explain" &&
        (isSelect(typedObj["expr"]) as boolean ||
            isInsert_Replace(typedObj["expr"]) as boolean ||
            isUpdate(typedObj["expr"]) as boolean ||
            isDeleteSingleTableNoUsing(typedObj["expr"]) as boolean ||
            isDeleteSingleTableAliased(typedObj["expr"]) as boolean ||
            isDeleteSingleTableUsing(typedObj["expr"]) as boolean ||
            isDeleteTargets(typedObj["expr"]) as boolean ||
            isDeleteFromTargets(typedObj["expr"]) as boolean) &&
        (typeof typedObj["format"] === "undefined" ||
            typedObj["format"] === "JSON" ||
            typedObj["format"] === "TREE" ||
            typedObj["format"] === "TRADITIONAL") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isCall(obj: unknown): obj is Call {
    const typedObj = obj as Call
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "call" &&
        isFunction(typedObj["expr"]) as boolean &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetAssign(obj: unknown): obj is SetAssign {
    const typedObj = obj as SetAssign
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "assign" &&
        (typedObj["left"] !== null &&
            typeof typedObj["left"] === "object" ||
            typeof typedObj["left"] === "function") &&
        typedObj["left"]["type"] === "var" &&
        typeof typedObj["left"]["name"] === "string" &&
        Array.isArray(typedObj["left"]["members"]) &&
        typedObj["left"]["members"].every((e: any) =>
            typeof e === "string"
        ) &&
        (typedObj["left"]["prefix"] === null ||
            typeof typedObj["left"]["prefix"] === "string") &&
        typeof typedObj["symbol"] === "string" &&
        isIntervalExprValue(typedObj["right"]) as boolean
    )
}

export function isSetStatement(obj: unknown): obj is SetStatement {
    const typedObj = obj as SetStatement
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "set" &&
        (typeof typedObj["keyword"] === "undefined" ||
            typedObj["keyword"] === null ||
            typeof typedObj["keyword"] === "string") &&
        Array.isArray(typedObj["expr"]) &&
        typedObj["expr"].every((e: any) =>
            isSetAssign(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetNames(obj: unknown): obj is SetNames {
    const typedObj = obj as SetNames
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "set" &&
        typedObj["keyword"] === "names" &&
        typeof typedObj["charset"] === "string" &&
        (typedObj["collate"] === null ||
            typeof typedObj["collate"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetCharset(obj: unknown): obj is SetCharset {
    const typedObj = obj as SetCharset
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "set" &&
        typedObj["keyword"] === "charset" &&
        typeof typedObj["charset"] === "string" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetTransaction(obj: unknown): obj is SetTransaction {
    const typedObj = obj as SetTransaction
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "set" &&
        typedObj["keyword"] === "transaction" &&
        (typedObj["scope"] === null ||
            typedObj["scope"] === "GLOBAL" ||
            typedObj["scope"] === "SESSION") &&
        Array.isArray(typedObj["modes"]) &&
        typedObj["modes"].every((e: any) =>
            isOriginValue(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetPassword(obj: unknown): obj is SetPassword {
    const typedObj = obj as SetPassword
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "set" &&
        typedObj["keyword"] === "password" &&
        (typedObj["user"] === null ||
            (typedObj["user"] !== null &&
                typeof typedObj["user"] === "object" ||
                typeof typedObj["user"] === "function") &&
            (isStringValue(typedObj["user"]["name"]) as boolean ||
                isOriginValue(typedObj["user"]["name"]) as boolean) &&
            (typedObj["user"]["host"] === null ||
                isStringValue(typedObj["user"]["host"]) as boolean)) &&
        isSetPasswordValue(typedObj["value"]) as boolean &&
        (typedObj["retain_current_password"] === null ||
            (typedObj["retain_current_password"] !== null &&
                typeof typedObj["retain_current_password"] === "object" ||
                typeof typedObj["retain_current_password"] === "function") &&
            typedObj["retain_current_password"]["type"] === "origin" &&
            typedObj["retain_current_password"]["value"] === "retain current password") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isSetPasswordValue(obj: unknown): obj is SetPasswordValue {
    const typedObj = obj as SetPasswordValue
    return (
        ((typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
            typedObj["type"] === "by" &&
            isStringValue(typedObj["value"]) as boolean &&
            (typedObj["replace"] === null ||
                isStringValue(typedObj["replace"]) as boolean) ||
            (typedObj !== null &&
                typeof typedObj === "object" ||
                typeof typedObj === "function") &&
            typedObj["type"] === "random" &&
            typedObj["value"] === null &&
            typedObj["replace"] === null)
    )
}

export function isLock(obj: unknown): obj is Lock {
    const typedObj = obj as Lock
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "lock" &&
        typedObj["keyword"] === "tables" &&
        Array.isArray(typedObj["tables"]) &&
        typedObj["tables"].every((e: any) =>
            isLockTable(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isLockTable(obj: unknown): obj is LockTable {
    const typedObj = obj as LockTable
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        isFrom(typedObj["table"]) as boolean &&
        (typedObj["lock_type"] !== null &&
            typeof typedObj["lock_type"] === "object" ||
            typeof typedObj["lock_type"] === "function") &&
        (typedObj["lock_type"]["type"] === "read" ||
            typedObj["lock_type"]["type"] === "write") &&
        (typeof typedObj["lock_type"]["suffix"] === "undefined" ||
            typedObj["lock_type"]["suffix"] === null) &&
        (typeof typedObj["lock_type"]["prefix"] === "undefined" ||
            typedObj["lock_type"]["prefix"] === null)
    )
}

export function isUnlock(obj: unknown): obj is Unlock {
    const typedObj = obj as Unlock
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "unlock" &&
        typedObj["keyword"] === "tables" &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isGrantUser(obj: unknown): obj is GrantUser {
    const typedObj = obj as GrantUser
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        (isStringValue(typedObj["name"]) as boolean ||
            (typedObj["name"] !== null &&
                typeof typedObj["name"] === "object" ||
                typeof typedObj["name"] === "function") &&
            typedObj["name"]["type"] === "origin" &&
            (typedObj["name"]["value"] === "current_user" ||
                typedObj["name"]["value"] === "current_user()")) &&
        (typedObj["host"] === null ||
            isStringValue(typedObj["host"]) as boolean) &&
        typeof typedObj["object_type"] === "undefined" &&
        typeof typedObj["priv_level"] === "undefined"
    )
}

export function isGrant(obj: unknown): obj is Grant {
    const typedObj = obj as Grant
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "grant" &&
        (typedObj["keyword"] === "priv" ||
            typedObj["keyword"] === "proxy" ||
            typedObj["keyword"] === "role") &&
        Array.isArray(typedObj["objects"]) &&
        typedObj["objects"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            (isStringValue(e["priv"]) as boolean ||
                isOriginValue(e["priv"]) as boolean ||
                (e["priv"] !== null &&
                    typeof e["priv"] === "object" ||
                    typeof e["priv"] === "function") &&
                e["priv"]["type"] === "string" &&
                typeof e["priv"]["value"] === "string" ||
                (e["priv"] !== null &&
                    typeof e["priv"] === "object" ||
                    typeof e["priv"] === "function") &&
                e["priv"]["type"] === "origin" &&
                Array.isArray(e["priv"]["value"]) &&
                typeof e["priv"]["value"][0] === "string" &&
                typeof e["priv"]["value"][1] === "undefined") &&
            (typeof e["columns"] === "undefined" ||
                e["columns"] === null ||
                Array.isArray(e["columns"]) &&
                e["columns"].every((e: any) =>
                    isColumnRefItem(e) as boolean
                ))
        ) &&
        (typeof typedObj["on"] === "undefined" ||
            isGrantUser(typedObj["on"]) as boolean ||
            (typedObj["on"] !== null &&
                typeof typedObj["on"] === "object" ||
                typeof typedObj["on"] === "function") &&
            (typedObj["on"]["object_type"] === null ||
                typedObj["on"]["object_type"] === "function" ||
                isOriginValue(typedObj["on"]["object_type"]) as boolean ||
                typedObj["on"]["object_type"] === "table" ||
                typedObj["on"]["object_type"] === "procedure") &&
            Array.isArray(typedObj["on"]["priv_level"]) &&
            typedObj["on"]["priv_level"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (e["prefix"] === null ||
                    typeof e["prefix"] === "string") &&
                typeof e["name"] === "string"
            )) &&
        (typedObj["to_from"] === "TO" ||
            typedObj["to_from"] === "FROM") &&
        Array.isArray(typedObj["user_or_roles"]) &&
        typedObj["user_or_roles"].every((e: any) =>
            isGrantUser(e) as boolean
        ) &&
        (typeof typedObj["with"] === "undefined" ||
            typedObj["with"] === null ||
            isOriginValue(typedObj["with"]) as boolean) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isBareOrQuotedName(obj: unknown): obj is BareOrQuotedName {
    const typedObj = obj as BareOrQuotedName
    return (
        (isStringValue(typedObj) as boolean ||
            isDefaultValue(typedObj) as boolean ||
            isQuotedName(typedObj) as boolean)
    )
}

export function isLoadData(obj: unknown): obj is LoadData {
    const typedObj = obj as LoadData
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "load_data" &&
        (typeof typedObj["mode"] === "undefined" ||
            typedObj["mode"] === null ||
            typeof typedObj["mode"] === "string") &&
        (typeof typedObj["local"] === "undefined" ||
            typedObj["local"] === null ||
            typeof typedObj["local"] === "string") &&
        isBareOrQuotedName(typedObj["file"]) as boolean &&
        (typeof typedObj["replace_ignore"] === "undefined" ||
            typedObj["replace_ignore"] === null ||
            typedObj["replace_ignore"] === "replace" ||
            typedObj["replace_ignore"] === "insert") &&
        (typedObj["table"] !== null &&
            typeof typedObj["table"] === "object" ||
            typeof typedObj["table"] === "function") &&
        (typedObj["table"]["db"] === null ||
            typeof typedObj["table"]["db"] === "string") &&
        typeof typedObj["table"]["table"] === "string" &&
        (typeof typedObj["partition"] === "undefined" ||
            typedObj["partition"] === null ||
            Array.isArray(typedObj["partition"]) &&
            typedObj["partition"].every((e: any) =>
                typeof e === "string"
            )) &&
        (typeof typedObj["character_set"] === "undefined" ||
            typedObj["character_set"] === null ||
            Array.isArray(typedObj["character_set"]) &&
            typeof typedObj["character_set"][0] === "string" &&
            Array.isArray(typedObj["character_set"][1]) &&
            typedObj["character_set"][1].every((e: any) =>
                typeof e === "string"
            ) &&
            isBareOrQuotedName(typedObj["character_set"][2]) as boolean) &&
        (typeof typedObj["fields"] === "undefined" ||
            typedObj["fields"] === null ||
            isLoadDataField(typedObj["fields"]) as boolean) &&
        (typeof typedObj["lines"] === "undefined" ||
            typedObj["lines"] === null ||
            isLoadDataLine(typedObj["lines"]) as boolean) &&
        (typeof typedObj["ignore"] === "undefined" ||
            typedObj["ignore"] === null ||
            (typedObj["ignore"] !== null &&
                typeof typedObj["ignore"] === "object" ||
                typeof typedObj["ignore"] === "function") &&
            (isNumberValue(typedObj["ignore"]["count"]) as boolean ||
                (typedObj["ignore"]["count"] !== null &&
                    typeof typedObj["ignore"]["count"] === "object" ||
                    typeof typedObj["ignore"]["count"] === "function") &&
                typedObj["ignore"]["count"]["type"] === "bigint" &&
                typeof typedObj["ignore"]["count"]["value"] === "string") &&
            typeof typedObj["ignore"]["suffix"] === "string") &&
        (typeof typedObj["column"] === "undefined" ||
            typedObj["column"] === null ||
            Array.isArray(typedObj["column"]) &&
            typedObj["column"].every((e: any) =>
                (e !== null &&
                    typeof e === "object" ||
                    typeof e === "function") &&
                (isNestedQueryAst(e["expr"]) as boolean ||
                    isStringValueExpr(e["expr"]) as boolean ||
                    isNumberValueExpr(e["expr"]) as boolean ||
                    isBoolValueExpr(e["expr"]) as boolean ||
                    isNullValueExpr(e["expr"]) as boolean ||
                    isColumnRefItem(e["expr"]) as boolean ||
                    isVar(e["expr"]) as boolean ||
                    isFunction(e["expr"]) as boolean ||
                    isCase(e["expr"]) as boolean ||
                    isAggrFunc(e["expr"]) as boolean ||
                    isBinary(e["expr"]) as boolean ||
                    isUnary(e["expr"]) as boolean ||
                    isCast(e["expr"]) as boolean ||
                    isExtractFunc(e["expr"]) as boolean ||
                    isAssign(e["expr"]) as boolean ||
                    isFulltextSearch(e["expr"]) as boolean ||
                    isParamMarker(e["expr"]) as boolean ||
                    isStar(e["expr"]) as boolean ||
                    isExprList(e["expr"]) as boolean) &&
                (e["as"] === null ||
                    typeof e["as"] === "string")
            )) &&
        (typeof typedObj["set"] === "undefined" ||
            typedObj["set"] === null ||
            Array.isArray(typedObj["set"]) &&
            typedObj["set"].every((e: any) =>
                isSetList(e) as boolean
            )) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isLoadDataField(obj: unknown): obj is LoadDataField {
    const typedObj = obj as LoadDataField
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["keyword"] === "string" &&
        (typedObj["terminated"] === null ||
            isStringValue(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string" ||
            isDefaultValue(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string" ||
            isQuotedName(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string") &&
        (typedObj["enclosed"] === null ||
            isStringValue(typedObj["enclosed"]) as boolean &&
            (typedObj["enclosed"] !== null &&
                typeof typedObj["enclosed"] === "object" ||
                typeof typedObj["enclosed"] === "function") &&
            typeof typedObj["enclosed"]["prefix"] === "string" ||
            isDefaultValue(typedObj["enclosed"]) as boolean &&
            (typedObj["enclosed"] !== null &&
                typeof typedObj["enclosed"] === "object" ||
                typeof typedObj["enclosed"] === "function") &&
            typeof typedObj["enclosed"]["prefix"] === "string" ||
            isQuotedName(typedObj["enclosed"]) as boolean &&
            (typedObj["enclosed"] !== null &&
                typeof typedObj["enclosed"] === "object" ||
                typeof typedObj["enclosed"] === "function") &&
            typeof typedObj["enclosed"]["prefix"] === "string") &&
        (typedObj["escaped"] === null ||
            isStringValue(typedObj["escaped"]) as boolean &&
            (typedObj["escaped"] !== null &&
                typeof typedObj["escaped"] === "object" ||
                typeof typedObj["escaped"] === "function") &&
            typeof typedObj["escaped"]["prefix"] === "string" ||
            isDefaultValue(typedObj["escaped"]) as boolean &&
            (typedObj["escaped"] !== null &&
                typeof typedObj["escaped"] === "object" ||
                typeof typedObj["escaped"] === "function") &&
            typeof typedObj["escaped"]["prefix"] === "string" ||
            isQuotedName(typedObj["escaped"]) as boolean &&
            (typedObj["escaped"] !== null &&
                typeof typedObj["escaped"] === "object" ||
                typeof typedObj["escaped"] === "function") &&
            typeof typedObj["escaped"]["prefix"] === "string")
    )
}

export function isLoadDataLine(obj: unknown): obj is LoadDataLine {
    const typedObj = obj as LoadDataLine
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typeof typedObj["keyword"] === "string" &&
        (typeof typedObj["starting"] === "undefined" ||
            isStringValue(typedObj["starting"]) as boolean &&
            (typedObj["starting"] !== null &&
                typeof typedObj["starting"] === "object" ||
                typeof typedObj["starting"] === "function") &&
            typeof typedObj["starting"]["prefix"] === "string" ||
            isDefaultValue(typedObj["starting"]) as boolean &&
            (typedObj["starting"] !== null &&
                typeof typedObj["starting"] === "object" ||
                typeof typedObj["starting"] === "function") &&
            typeof typedObj["starting"]["prefix"] === "string" ||
            isQuotedName(typedObj["starting"]) as boolean &&
            (typedObj["starting"] !== null &&
                typeof typedObj["starting"] === "object" ||
                typeof typedObj["starting"] === "function") &&
            typeof typedObj["starting"]["prefix"] === "string") &&
        (typeof typedObj["terminated"] === "undefined" ||
            isStringValue(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string" ||
            isDefaultValue(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string" ||
            isQuotedName(typedObj["terminated"]) as boolean &&
            (typedObj["terminated"] !== null &&
                typeof typedObj["terminated"] === "object" ||
                typeof typedObj["terminated"] === "function") &&
            typeof typedObj["terminated"]["prefix"] === "string")
    )
}

export function isTruncate(obj: unknown): obj is Truncate {
    const typedObj = obj as Truncate
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "truncate" &&
        typedObj["keyword"] === "table" &&
        Array.isArray(typedObj["name"]) &&
        typedObj["name"].every((e: any) =>
            isFrom(e) as boolean
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isOptimize(obj: unknown): obj is Optimize {
    const typedObj = obj as Optimize
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "optimize" &&
        (typedObj["modifier"] === null ||
            typedObj["modifier"] === "no_write_to_binlog" ||
            typedObj["modifier"] === "local") &&
        Array.isArray(typedObj["tables"]) &&
        typedObj["tables"].every((e: any) =>
            (e !== null &&
                typeof e === "object" ||
                typeof e === "function") &&
            (e["db"] === null ||
                typeof e["db"] === "string") &&
            typeof e["table"] === "string"
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isRename(obj: unknown): obj is Rename {
    const typedObj = obj as Rename
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "rename" &&
        Array.isArray(typedObj["table"]) &&
        typedObj["table"].every((e: any) =>
            Array.isArray(e) &&
            (e[0] !== null &&
                typeof e[0] === "object" ||
                typeof e[0] === "function") &&
            (e[0]["db"] === null ||
                typeof e[0]["db"] === "string") &&
            typeof e[0]["table"] === "string" &&
            (e[1] !== null &&
                typeof e[1] === "object" ||
                typeof e[1] === "function") &&
            (e[1]["db"] === null ||
                typeof e[1]["db"] === "string") &&
            typeof e[1]["table"] === "string"
        ) &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isTransaction(obj: unknown): obj is Transaction {
    const typedObj = obj as Transaction
    return (
        (typedObj !== null &&
            typeof typedObj === "object" ||
            typeof typedObj === "function") &&
        typedObj["type"] === "transaction" &&
        (typedObj["expr"] !== null &&
            typeof typedObj["expr"] === "object" ||
            typeof typedObj["expr"] === "function") &&
        isOriginValue(typedObj["expr"]["action"]) as boolean &&
        (typeof typedObj["expr"]["keyword"] === "undefined" ||
            typedObj["expr"]["keyword"] === null ||
            typedObj["expr"]["keyword"] === "TRANSACTION" ||
            typedObj["expr"]["keyword"] === "WORK") &&
        (typeof typedObj["expr"]["modes"] === "undefined" ||
            typedObj["expr"]["modes"] === null ||
            Array.isArray(typedObj["expr"]["modes"]) &&
            typedObj["expr"]["modes"].every((e: any) =>
                isOriginValue(e) as boolean
            )) &&
        (typeof typedObj["expr"]["savepoint"] === "undefined" ||
            typedObj["expr"]["savepoint"] === null ||
            typeof typedObj["expr"]["savepoint"] === "string") &&
        (typeof typedObj["loc"] === "undefined" ||
            isLocationRange(typedObj["loc"]) as boolean)
    )
}

export function isAST(obj: unknown): obj is AST {
    const typedObj = obj as AST
    return (
        (isValues(typedObj) as boolean ||
            isSelect(typedObj) as boolean ||
            isInsert_Replace(typedObj) as boolean ||
            isUpdate(typedObj) as boolean ||
            isDeleteSingleTableNoUsing(typedObj) as boolean ||
            isDeleteSingleTableAliased(typedObj) as boolean ||
            isDeleteSingleTableUsing(typedObj) as boolean ||
            isDeleteTargets(typedObj) as boolean ||
            isDeleteFromTargets(typedObj) as boolean ||
            isAlter(typedObj) as boolean ||
            isUse(typedObj) as boolean ||
            isCreateTable(typedObj) as boolean ||
            isCreateDatabase(typedObj) as boolean ||
            isCreateSchema(typedObj) as boolean ||
            isCreateIndex(typedObj) as boolean ||
            isCreateView(typedObj) as boolean ||
            isCreateTrigger(typedObj) as boolean ||
            isAlterUser(typedObj) as boolean ||
            isCreateUser(typedObj) as boolean ||
            isDropTable(typedObj) as boolean ||
            isDropDatabase(typedObj) as boolean ||
            isDropView(typedObj) as boolean ||
            isDropIndex(typedObj) as boolean ||
            isDropTrigger(typedObj) as boolean ||
            isShowLogs(typedObj) as boolean ||
            isShowStatus(typedObj) as boolean ||
            isShowTables(typedObj) as boolean ||
            isShowVariables(typedObj) as boolean ||
            isShowSimple(typedObj) as boolean ||
            isShowProfile(typedObj) as boolean ||
            isShowWarningsErrors(typedObj) as boolean ||
            isShowProcedureFunctionStatus(typedObj) as boolean ||
            isShowBinlogEvents(typedObj) as boolean ||
            isShowCharacterSet(typedObj) as boolean ||
            isShowCollationDatabases(typedObj) as boolean ||
            isShowColumnsIndexes(typedObj) as boolean ||
            isShowCreateTable(typedObj) as boolean ||
            isShowCreateView(typedObj) as boolean ||
            isShowCreateEvent(typedObj) as boolean ||
            isShowCreateTrigger(typedObj) as boolean ||
            isShowCreateProcedure(typedObj) as boolean ||
            isShowCreateDatabase(typedObj) as boolean ||
            isShowGrants(typedObj) as boolean ||
            isDesc(typedObj) as boolean ||
            isExplain(typedObj) as boolean ||
            isCall(typedObj) as boolean ||
            isSetStatement(typedObj) as boolean ||
            isSetNames(typedObj) as boolean ||
            isSetCharset(typedObj) as boolean ||
            isSetTransaction(typedObj) as boolean ||
            isSetPassword(typedObj) as boolean ||
            isLock(typedObj) as boolean ||
            isUnlock(typedObj) as boolean ||
            isGrant(typedObj) as boolean ||
            isLoadData(typedObj) as boolean ||
            isTruncate(typedObj) as boolean ||
            isOptimize(typedObj) as boolean ||
            isRename(typedObj) as boolean ||
            isTransaction(typedObj) as boolean)
    )
}

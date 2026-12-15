import { EventEmitter } from 'node:events';

export class SQLMode extends EventEmitter {
  private _sqlMode: string;
  private _modeAnsiQuotes = false;
  private _modeStrict = false;
  private _modeStrictAllTables = false;
  private _modeNoAutoValueOnZero = false;
  constructor(sql_mode: string) {
    super();
    this._sqlMode = sql_mode;
    this._parseSQLMode();
  }
  public get sqlMode() {
    return this._sqlMode;
  }
  public set sqlMode(sql_mode: string) {
    this._sqlMode = sql_mode;
    this._parseSQLMode();
  }
  public get modeAnsiQuotes() {
    return this._modeAnsiQuotes;
  }
  public get strictMode() {
    return this._modeStrict;
  }
  public get strictAllTablesMode() {
    return this._modeStrictAllTables;
  }
  public get modeNoAutoValueOnZero() {
    return this._modeNoAutoValueOnZero;
  }
  private _parseSQLMode() {
    const mode = this._sqlMode.toLowerCase();
    this._modeAnsiQuotes = mode.includes('ansi_quotes');
    this._modeNoAutoValueOnZero = mode.includes('no_auto_value_on_zero');
    this._modeStrictAllTables = mode.includes('strict_all_tables');
    this._modeStrict =
      mode.includes('strict_trans_tables') || this._modeStrictAllTables;
  }
}

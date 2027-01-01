import * as churn from './churn';
import * as decimal from './decimal';
import * as deleteScenario from './delete';
import * as derived from './derived';
import * as insert from './insert';
import * as join from './join';
import * as selectGroup from './select_group';
import * as selectPoint from './select_point';
import * as selectScan from './select_scan';
import * as sort from './sort';
import * as update from './update';

import type { CaseDef } from '../types';

export interface BenchCase {
  id: string;
  scenario: string;
  def: CaseDef;
}

const SCENARIOS: Record<string, CaseDef[]> = {
  select_scan: selectScan.cases,
  sort: sort.cases,
  select_point: selectPoint.cases,
  select_group: selectGroup.cases,
  derived: derived.cases,
  join: join.cases,
  insert: insert.cases,
  update: update.cases,
  delete: deleteScenario.cases,
  churn: churn.cases,
  decimal: decimal.cases,
};

export function allCases(): BenchCase[] {
  return Object.entries(SCENARIOS).flatMap(([scenario, defs]) =>
    defs.map((def) => ({ id: `${scenario}/${def.name}`, scenario, def }))
  );
}

export function selectCases(filter: string[]): BenchCase[] {
  return allCases().filter(
    (c) =>
      filter.length === 0 || filter.some((f) => f === c.scenario || f === c.id)
  );
}

export function findCaseDef(id: string): CaseDef | undefined {
  return allCases().find((c) => c.id === id)?.def;
}

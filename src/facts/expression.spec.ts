import { describe, expect, it } from 'vitest';
import {
  evaluateExpression,
  ExpressionError,
  expressionRefs,
  inferType,
  parseExpression,
  type EvalEnv,
  type TypeScope,
} from './expression.js';

// ── the formula language, held to its decisions ─────────────────────────────

const scope: TypeScope = {
  fact: (key) =>
    (
      ({
        'record.status': 'string',
        'record.submitted_at': 'datetime',
        'record.balance_due_cents': 'money',
        'record.open_task_count': 'integer',
        'intake.valuation': 'number',
        'intake.units': 'integer',
        'intake.rush': 'boolean',
        'type.task_types': 'string[]',
      }) as const
    )[key],
  collection: (name) => ({ inspections: 'inspection', fees: 'fee' })[name],
  property: (subject, name) =>
    (
      ({
        inspection: { status: 'string', type: 'string' },
        fee: { amount_cents: 'money', status: 'string' },
      }) as const
    )[subject]?.[name as 'status'],
};

const NOW = new Date('2026-09-17T12:00:00Z');
const env = (
  facts: Record<string, unknown>,
  items: Record<string, Record<string, unknown>[]> = {},
): EvalEnv => ({
  fact: (key) => facts[key],
  items: (name) => items[name] ?? [],
  now: NOW,
});

const run = (
  source: string,
  facts: Record<string, unknown>,
  items?: Record<string, Record<string, unknown>[]>,
) => evaluateExpression(parseExpression(source), env(facts, items));

describe('parsing', () => {
  it('reads precedence the way arithmetic and boolean logic expect', () => {
    expect(run('1 + 2 * 3', {})).toBe(7);
    expect(run('(1 + 2) * 3', {})).toBe(9);
    expect(run('-2 * 3', {})).toBe(-6);
    expect(run('true or false and false', {})).toBe(true);
    expect(run('not true or true', {})).toBe(true);
    expect(run('1 < 2 and 2 < 3', {})).toBe(true);
  });

  it('names: dotted is a fact, bare is a property (inside an aggregate)', () => {
    const refs = expressionRefs(
      parseExpression(
        "intake.valuation > 1000 and count(inspections where status == 'Failed') > 0",
      ),
    );
    expect(refs).toEqual({
      facts: ['intake.valuation'],
      collections: [{ name: 'inspections', properties: ['status'] }],
    });
  });

  it('rejects what it should, naming the position', () => {
    expect(() => parseExpression('1 +')).toThrow(ExpressionError);
    expect(() => parseExpression("'unterminated")).toThrow(/unterminated/);
    expect(() => parseExpression('1 2')).toThrow(/unexpected input/);
    expect(() => parseExpression('case end')).toThrow(/at least one/);
    expect(() => parseExpression('a $ b')).toThrow(/unexpected character/);
    expect(() => parseExpression('('.repeat(40) + '1' + ')'.repeat(40))).toThrow(/nested/);
  });
});

describe('typing — a bad formula cannot exist', () => {
  const t = (source: string) => inferType(parseExpression(source), scope);

  it('infers arithmetic, comparison, dates, case, aggregates and calls', () => {
    expect(t('intake.valuation * 0.01')).toBe('number');
    expect(t('intake.units + 1')).toBe('integer');
    expect(t('intake.units / 2')).toBe('number');
    expect(t('days_since(record.submitted_at)')).toBe('integer');
    expect(t('days_since(record.submitted_at) > 30')).toBe('boolean');
    expect(t("case when intake.valuation > 100000 then 'major' else 'minor' end")).toBe('string');
    expect(t("count(inspections where status == 'Failed')")).toBe('integer');
    expect(t("sum(fees.amount_cents where status == 'Due')")).toBe('integer');
    expect(t('avg(fees.amount_cents)')).toBe('number');
    expect(t('coalesce(intake.units, 1)')).toBe('integer');
    expect(t("contains(type.task_types, 'PlanReview')")).toBe('boolean');
    expect(t('round(intake.valuation / 1000, 1)')).toBe('number');
    expect(t("if(intake.rush, 'rush', 'normal')")).toBe('string');
  });

  it('refuses unknown facts, wrong operand types, bare names outside aggregates, unknown functions', () => {
    expect(() => t('intake.nope + 1')).toThrow(/unknown fact 'intake.nope'/);
    expect(() => t('record.status + 1')).toThrow(/needs numbers/);
    expect(() => t('intake.valuation and true')).toThrow(/needs booleans/);
    expect(() => t('status == 1')).toThrow(/bare names belong inside an aggregate/);
    expect(() => t("record.status < 'x' and intake.units > 'y'")).toThrow(/cannot compare/);
    expect(() => t("case when intake.rush then 1 else 'no' end")).toThrow(/mixes/);
    expect(() => t('frobnicate(1)')).toThrow(/unknown function/);
    expect(() => t('count(inspections.status)')).toThrow(/count takes the collection/);
    expect(() => t('sum(inspections)')).toThrow(/needs a property/);
    expect(() => t('sum(inspections.status)')).toThrow(/needs a number/);
    expect(() => t('count(nothing)')).toThrow(/not a collection/);
    expect(() => t('days_since(intake.valuation)')).toThrow(/must be a date/);
    expect(() => t('null')).toThrow(/coalesce or case/);
  });
});

describe('evaluation — null propagates, errors name themselves', () => {
  it('computes over facts, dates and collections', () => {
    const facts = {
      'intake.valuation': 250_000,
      'record.submitted_at': '2026-08-01T00:00:00Z',
      'record.status': 'Under Review',
      'type.task_types': ['ApplicationReview', 'PlanReview'],
    };
    const items = {
      inspections: [{ status: 'Failed' }, { status: 'Passed' }, { status: 'Failed' }],
      fees: [
        { amount_cents: 100, status: 'Due' },
        { amount_cents: 250, status: 'Paid' },
        { amount_cents: null, status: 'Due' },
      ],
    };
    expect(run('intake.valuation * 0.01', facts)).toBe(2500);
    expect(run('days_since(record.submitted_at)', facts)).toBe(47);
    expect(
      run("days_since(record.submitted_at) > 30 and record.status == 'Under Review'", facts),
    ).toBe(true);
    expect(
      run(
        "case when intake.valuation > 100000 then 'major' when intake.valuation > 25000 then 'minor' else 'exempt' end",
        facts,
      ),
    ).toBe('major');
    expect(run("count(inspections where status == 'Failed')", facts, items)).toBe(2);
    expect(run("sum(fees.amount_cents where status == 'Due')", facts, items)).toBe(100);
    expect(run('avg(fees.amount_cents)', facts, items)).toBe(175);
    expect(run("max(fees.amount_cents where status == 'Waived')", facts, items)).toBeNull();
    expect(run('count(fees where amount_cents > 150)', facts, items)).toBe(1);
    expect(run("contains(type.task_types, 'PlanReview')", facts)).toBe(true);
    expect(run('upper(record.status)', facts)).toBe('UNDER REVIEW');
    expect(run('days_between(record.submitted_at, now())', facts)).toBe(47);
  });

  it('null propagates through arithmetic, comparison and boolean ops; coalesce and case/else stop it', () => {
    expect(run('intake.valuation * 2', {})).toBeNull();
    expect(run('intake.valuation > 1', {})).toBeNull();
    expect(run('intake.rush and true', {})).toBeNull();
    // a decided side short-circuits even when the other is null
    expect(run('intake.rush and false', {})).toBe(false);
    expect(run('intake.rush or true', {})).toBe(true);
    expect(run('coalesce(intake.units, 1)', {})).toBe(1);
    expect(run("case when intake.rush then 'r' end", {})).toBeNull();
    expect(run("case when intake.rush then 'r' else 'n' end", {})).toBe('n');
    expect(run('days_since(record.submitted_at)', {})).toBeNull();
  });

  it('division by zero and runtime type mismatches are errors', () => {
    expect(() => run('1 / intake.units', { 'intake.units': 0 })).toThrow(/division by zero/);
    expect(() => run('intake.valuation + 1', { 'intake.valuation': 'ten' })).toThrow(
      /not a number/,
    );
    expect(() =>
      run('days_since(record.submitted_at)', { 'record.submitted_at': 'yesterday' }),
    ).toThrow(/not a date/);
  });
});

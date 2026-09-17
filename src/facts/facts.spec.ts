import { describe, expect, it } from 'vitest';
import { evaluate } from '../rules/conditions.js';
import { defineFacts } from '../rules/facts.js';
import { codeFacts, factCatalog, subject, validateDefinition } from './catalog.js';
import { factDefinition, factVersion, inScope, type FactDefinition } from './definition.js';
import { checkPath, reachablePaths, type PropertyCatalog } from './path.js';
import { annotateChecks, resolveFacts, resolveLoaded, toFacts, type FactGraph } from './resolve.js';
import type { CallerContext } from '../context.js';

// ── a small app graph: invoices → customer → address ────────────────────────

interface Address {
  city: string;
  country: string;
}
interface Customer {
  name: string;
  tier: string;
  address: Address | null;
}
interface Invoice {
  id: string;
  totalCents: number;
  status: string;
  issuedAt: Date | null;
  customer: Customer | null;
  lines: { sku: string }[];
}

const properties: PropertyCatalog = {
  invoice: {
    customer: { kind: 'ref', subject: 'customer', label: 'Customer' },
    lines: { kind: 'collection', subject: 'line', label: 'Lines' },
    status: { kind: 'scalar', type: 'string', label: 'Status', enumValues: ['draft', 'sent'] },
    total_cents: { kind: 'scalar', type: 'money', label: 'Total' },
    issued_at: { kind: 'scalar', type: 'datetime', label: 'Issued at' },
  },
  customer: {
    name: { kind: 'scalar', type: 'string', label: 'Name' },
    tier: { kind: 'scalar', type: 'string', label: 'Tier' },
    address: { kind: 'ref', subject: 'address', label: 'Address' },
  },
  address: {
    city: { kind: 'scalar', type: 'string', label: 'City' },
    country: { kind: 'scalar', type: 'string', label: 'Country' },
  },
  line: { sku: { kind: 'scalar', type: 'string', label: 'SKU' } },
};

const invoices: Record<string, Invoice> = {
  'inv-1': {
    id: 'inv-1',
    totalCents: 120_00,
    status: 'sent',
    issuedAt: new Date('2026-09-01T10:00:00Z'),
    customer: { name: 'Acme', tier: 'gold', address: { city: 'Eureka', country: 'US' } },
    lines: [{ sku: 'A' }],
  },
  'inv-2': {
    id: 'inv-2',
    totalCents: 5_00,
    status: 'draft',
    issuedAt: null,
    customer: { name: 'Bob', tier: 'basic', address: null },
    lines: [],
  },
};

const reads: string[] = [];
const graph: FactGraph = {
  properties,
  async root(_ctx, ref) {
    return ref.subject === 'invoice' ? (invoices[ref.id] ?? null) : null;
  },
  async read(_ctx, node, property) {
    reads.push(`${node.subject}.${property}`);
    const value = node.value as Record<string, unknown>;
    // the app's own naming: a property catalog name → a DTO field
    const field: Record<string, string> = { total_cents: 'totalCents', issued_at: 'issuedAt' };
    return value[field[property] ?? property];
  },
};

const INVOICE_FACTS = defineFacts({
  'invoice.total_cents': { type: 'money', label: 'Total', description: 'in cents' },
  'invoice.is_sent': { type: 'boolean', label: 'Sent?', description: '' },
  'invoice.line_count': { type: 'integer', label: 'Lines', description: '' },
});

const INVOICE = subject<Invoice>('invoice');
const invoiceCode = codeFacts(INVOICE, INVOICE_FACTS, {
  'invoice.total_cents': (i) => i.totalCents,
  'invoice.is_sent': (i) => i.status === 'sent',
  'invoice.line_count': (i) => i.lines.length,
});

const cityFact: FactDefinition = factDefinition.parse({
  key: 'customer.city',
  subject: 'invoice',
  type: 'string',
  label: 'Customer city',
  recipe: {
    kind: 'path',
    steps: [{ property: 'customer' }, { property: 'address' }, { property: 'city' }],
  },
});
const tierFact: FactDefinition = factDefinition.parse({
  key: 'customer.tier',
  subject: 'invoice',
  type: 'string',
  label: 'Customer tier',
  recipe: { kind: 'path', steps: [{ property: 'customer' }, { property: 'tier' }] },
});
const issuedFact: FactDefinition = factDefinition.parse({
  key: 'invoice.issued_at',
  subject: 'invoice',
  type: 'datetime',
  label: 'Issued at',
  recipe: { kind: 'path', steps: [{ property: 'issued_at' }] },
});

const ctx: CallerContext = {
  requestId: 'r',
  transport: 'test',
  actor: { type: 'user', userId: 'u1' },
  grants: { modules: new Set(), permissions: new Set() },
  identity: {},
  hop: 0,
};

describe('path validation — the save-time guarantee', () => {
  it('accepts a path that ends on a scalar and reports its type and the subjects crossed', () => {
    expect(checkPath('invoice', cityFact.recipe as never, properties)).toEqual({
      ok: true,
      type: 'string',
      enumValues: undefined,
      subjects: ['invoice', 'customer', 'address'],
    });
  });

  it('names the failure: unknown property, stepping into a value, picking from a collection, ending on a ref', () => {
    const p = (steps: string[]) => ({
      kind: 'path' as const,
      steps: steps.map((property) => ({ property })),
    });
    expect(checkPath('invoice', p(['customre']), properties)).toMatchObject({
      ok: false,
      reason: "'invoice' has no property 'customre'",
    });
    expect(checkPath('invoice', p(['status', 'x']), properties)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('is a value'),
    });
    expect(checkPath('invoice', p(['lines', 'sku']), properties)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('is a collection'),
    });
    expect(checkPath('invoice', p(['customer']), properties)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not a value'),
    });
  });

  it('validateDefinition also holds the declared type to what the path yields', () => {
    expect(validateDefinition(cityFact, properties)).toBeNull();
    expect(validateDefinition({ ...cityFact, type: 'number' }, properties)).toBe(
      "path yields 'string', definition declares 'number'",
    );
  });

  it('reachablePaths lists every scalar a builder may offer, breadth-limited', () => {
    const paths = reachablePaths('invoice', properties, 3);
    expect(paths.map((p) => p.steps.join('.'))).toEqual([
      'status',
      'total_cents',
      'issued_at',
      'customer.name',
      'customer.tier',
      'customer.address.city',
      'customer.address.country',
    ]);
    expect(paths[0]).toMatchObject({
      type: 'string',
      enumValues: ['draft', 'sent'],
      label: 'Status',
    });
  });
});

describe('keys', () => {
  it('accepts a lowercase namespace with the app’s own segment casing; rejects the rest', () => {
    for (const key of ['record.status', 'intake.usesPropane', 'location.in_tsunami_zone', 'a.b.c1'])
      expect(factDefinition.shape.key.safeParse(key).success, key).toBe(true);
    for (const key of ['Record.status', 'status', 'record.', '.status', 'record status'])
      expect(factDefinition.shape.key.safeParse(key).success, key).toBe(false);
  });
});

describe('versions and scope', () => {
  it('the version hashes MEANING — relabeling keeps it, retyping or repathing changes it', () => {
    const v = factVersion(cityFact);
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(factVersion({ ...cityFact, label: 'City of the customer' })).toBe(v);
    expect(factVersion({ ...cityFact, type: 'number' })).not.toBe(v);
    expect(factVersion(tierFact)).not.toBe(v);
    expect(factVersion({ ...cityFact, status: 'retired' })).toBe(v); // retirement is not a meaning change
  });

  it('a scoped definition is in play only where every scope key matches', () => {
    const scoped = { scope: { recordTypeId: 'bld' } };
    expect(inScope(scoped, { recordTypeId: 'bld' })).toBe(true);
    expect(inScope(scoped, { recordTypeId: 'roof' })).toBe(false);
    expect(inScope(scoped, {})).toBe(false);
    expect(inScope({ scope: {} }, { anything: 'x' })).toBe(true);
  });
});

describe('the merged catalog', () => {
  it('folds code sets and stored definitions into one registry; descriptors carry subject and enums', () => {
    const catalog = factCatalog({
      code: [invoiceCode],
      definitions: [cityFact, tierFact],
      properties,
    });
    expect(catalog.facts.map((f) => `${f.source}:${f.definition.key}`)).toEqual([
      'code:invoice.total_cents',
      'code:invoice.is_sent',
      'code:invoice.line_count',
      'stored:customer.city',
      'stored:customer.tier',
    ]);
    expect(catalog.descriptors()).toContainEqual({
      name: 'customer.city',
      label: 'Customer city',
      type: 'string',
      description: '',
      enumValues: undefined,
      subject: 'invoice',
      retired: false,
    });
    expect(catalog.problems).toEqual([]);
  });

  it('config-derived definitions sit between code and stored: listed as config, and a stored duplicate is named', () => {
    const catalog = factCatalog({
      code: [invoiceCode],
      config: [tierFact],
      definitions: [{ ...tierFact, label: 'Someone’s tier' }, cityFact],
      properties,
    });
    expect(catalog.facts.map((f) => `${f.source}:${f.definition.key}`)).toEqual([
      'code:invoice.total_cents',
      'code:invoice.is_sent',
      'code:invoice.line_count',
      'config:customer.tier',
      'stored:customer.city',
    ]);
    expect(catalog.problems).toEqual([
      { key: 'customer.tier', reason: 'key is already defined (config)' },
    ]);
  });

  it('is defensive about stored rows: a stale path, a code-key collision, or a code recipe is excluded and named', () => {
    const stale = {
      ...cityFact,
      key: 'customer.zip',
      recipe: { kind: 'path' as const, steps: [{ property: 'zip' }] },
    };
    const collision = { ...cityFact, key: 'invoice.is_sent' };
    const sneaky = { ...cityFact, key: 'customer.x', recipe: { kind: 'code' as const } };
    const catalog = factCatalog({
      code: [invoiceCode],
      definitions: [stale, collision, sneaky, { nonsense: true } as never],
      properties,
    });
    expect(catalog.facts).toHaveLength(3);
    expect(catalog.problems).toEqual([
      { key: 'customer.zip', reason: "'invoice' has no property 'zip'" },
      { key: 'invoice.is_sent', reason: 'key is taken by a code fact' },
      { key: 'customer.x', reason: 'code recipes are registered in code' },
      { key: '?', reason: expect.any(String) },
    ]);
  });

  it('two code sets claiming one key is a programmer error — it throws at assembly', () => {
    expect(() => factCatalog({ code: [invoiceCode, invoiceCode] })).toThrow(/declared by two/);
  });
});

describe('formula facts in the catalog', () => {
  const formula = (key: string, expression: string, type = 'number') =>
    factDefinition.parse({
      key,
      subject: 'invoice',
      type,
      label: key,
      recipe: { kind: 'formula', expression },
    });

  it('types a formula against the other facts and records what it reads; a formula may read a formula', () => {
    const catalog = factCatalog({
      code: [invoiceCode],
      definitions: [
        cityFact,
        formula('invoice.total_dollars', 'invoice.total_cents / 100'),
        formula('invoice.big', 'invoice.total_dollars > 100', 'boolean'),
        formula('invoice.line_share', 'invoice.line_count / 10'),
      ],
      properties,
    });
    expect(catalog.problems).toEqual([]);
    expect(catalog.get('invoice.total_dollars')?.reads).toEqual(['invoice.total_cents']);
    expect(catalog.get('invoice.big')?.reads).toEqual(['invoice.total_dollars']);
  });

  it('a formula with a bad expression, an unknown fact, a type mismatch, or a cycle is a named problem', () => {
    const catalog = factCatalog({
      code: [invoiceCode],
      definitions: [
        formula('invoice.broken', 'invoice.total_cents +'),
        formula('invoice.unknown', 'invoice.nope * 2'),
        formula('invoice.mistyped', 'invoice.is_sent and true'),
        formula('invoice.a', 'invoice.b + 1'),
        formula('invoice.b', 'invoice.a + 1'),
        formula('invoice.fine', 'invoice.total_cents * 2', 'money'),
      ],
      properties,
    });
    expect(catalog.facts.map((f) => f.definition.key)).toContain('invoice.fine');
    expect(catalog.problems).toEqual([
      { key: 'invoice.broken', reason: 'unexpected end of expression' },
      { key: 'invoice.unknown', reason: "unknown fact 'invoice.nope'" },
      { key: 'invoice.mistyped', reason: "formula yields 'boolean', definition declares 'number'" },
      { key: 'invoice.a', reason: 'circular reference between formulas' },
      { key: 'invoice.b', reason: 'circular reference between formulas' },
    ]);
  });

  it('resolves formulas over resolved inputs and collections; an absent input is an absent result', async () => {
    const catalog = factCatalog({
      code: [invoiceCode],
      definitions: [
        cityFact,
        formula('invoice.total_dollars', 'invoice.total_cents / 100'),
        formula(
          'invoice.big_in_eureka',
          "customer.city == 'Eureka' and invoice.total_dollars > 100",
          'boolean',
        ),
        formula('invoice.in_eureka', "customer.city == 'Eureka'", 'boolean'),
        formula('invoice.a_lines', "count(lines where sku == 'A')", 'integer'),
      ],
      properties,
    });
    const [a, b] = await resolveFacts({ graph, catalog }, ctx, [
      { subject: 'invoice', id: 'inv-1' },
      { subject: 'invoice', id: 'inv-2' },
    ]);
    expect(a!.outcomes['invoice.total_dollars']).toEqual({ status: 'resolved', value: 120 });
    expect(a!.outcomes['invoice.big_in_eureka']).toEqual({ status: 'resolved', value: true });
    expect(a!.outcomes['invoice.a_lines']).toEqual({ status: 'resolved', value: 1 });
    // inv-2 has no address → city absent → a formula over it is absent, not an
    // error; three-valued logic still lets a decided side win (5 > 100 is false)
    expect(b!.outcomes['invoice.in_eureka']).toEqual({ status: 'absent' });
    expect(b!.outcomes['invoice.big_in_eureka']).toEqual({ status: 'resolved', value: false });
    expect(b!.outcomes['invoice.a_lines']).toEqual({ status: 'resolved', value: 0 });
  });
});

describe('resolution — outcomes under the bag', () => {
  const catalog = factCatalog({
    code: [invoiceCode],
    definitions: [cityFact, tierFact, issuedFact],
    properties,
  });

  it('resolves code and path facts for a set of subjects, with versions, memoising shared prefixes', async () => {
    reads.length = 0;
    const [a, b] = await resolveFacts({ graph, catalog }, ctx, [
      { subject: 'invoice', id: 'inv-1' },
      { subject: 'invoice', id: 'inv-2' },
    ]);
    expect(a!.outcomes).toEqual({
      'invoice.total_cents': { status: 'resolved', value: 120_00 },
      'invoice.is_sent': { status: 'resolved', value: true },
      'invoice.line_count': { status: 'resolved', value: 1 },
      'customer.city': { status: 'resolved', value: 'Eureka' },
      'customer.tier': { status: 'resolved', value: 'gold' },
      'invoice.issued_at': { status: 'resolved', value: new Date('2026-09-01T10:00:00Z') },
    });
    expect(a!.versions['customer.city']).toBe(factVersion(cityFact));
    // inv-2: no address → city ABSENT (not error); no issuedAt → absent
    expect(b!.outcomes['customer.city']).toEqual({ status: 'absent' });
    expect(b!.outcomes['invoice.issued_at']).toEqual({ status: 'absent' });
    expect(b!.outcomes['customer.tier']).toEqual({ status: 'resolved', value: 'basic' });
    // 'customer' was read once per invoice although two facts walk through it
    expect(reads.filter((r) => r === 'invoice.customer')).toHaveLength(2);
  });

  it('a missing subject is an ERROR on every fact — never an empty bag', async () => {
    const [r] = await resolveFacts({ graph, catalog }, ctx, [{ subject: 'invoice', id: 'nope' }]);
    expect(r!.outcomes['invoice.is_sent']).toEqual({ status: 'error', error: 'subject not found' });
    expect(Object.keys(r!.outcomes)).toHaveLength(6);
  });

  it('a resolver returning the wrong type is an error, and a throwing resolver too', async () => {
    const bad = codeFacts(
      INVOICE,
      defineFacts({
        'invoice.bad_type': { type: 'number', label: 'x', description: '' },
        'invoice.throws': { type: 'string', label: 'y', description: '' },
      }),
      {
        'invoice.bad_type': () => 'not a number' as never,
        'invoice.throws': () => {
          throw new Error('boom');
        },
      },
    );
    const r = await resolveLoaded({ graph, catalog: factCatalog({ code: [bad] }) }, ctx, {
      subject: 'invoice',
      id: 'inv-1',
      value: invoices['inv-1'],
    });
    expect(r.outcomes).toEqual({
      'invoice.bad_type': { status: 'error', error: 'expected number, got string' },
      'invoice.throws': { status: 'error', error: 'boom' },
    });
  });

  it('a stored path whose property vanished from the graph errors at resolve — the catalog already excluded it, so this is the belt to that suspender', async () => {
    const drifted: FactGraph = { ...graph, properties: { ...properties, address: {} } };
    const r = await resolveLoaded(
      { graph: drifted, catalog },
      ctx,
      { subject: 'invoice', id: 'inv-1', value: invoices['inv-1'] },
      { keys: ['customer.city'] },
    );
    expect(r.outcomes).toEqual({
      'customer.city': { status: 'error', error: "'address' has no property 'city'" },
    });
  });

  it('keys and scope narrow what resolves', async () => {
    const scopedCatalog = factCatalog({
      code: [invoiceCode],
      definitions: [{ ...tierFact, scope: { region: 'eu' } }],
      properties,
    });
    const r = await resolveLoaded(
      { graph, catalog: scopedCatalog },
      ctx,
      { subject: 'invoice', id: 'inv-1', value: invoices['inv-1'] },
      { keys: ['invoice.is_sent', 'customer.tier'], scope: { region: 'us' } },
    );
    expect(Object.keys(r.outcomes)).toEqual(['invoice.is_sent']);
  });

  it('toFacts + evaluate + annotateChecks: the evaluator fails closed, the trail says WHY', async () => {
    const [r] = await resolveFacts({ graph, catalog }, ctx, [{ subject: 'invoice', id: 'inv-2' }]);
    const facts = toFacts(r!.outcomes);
    expect(facts).toEqual({
      'invoice.total_cents': 5_00,
      'invoice.is_sent': false,
      'invoice.line_count': 0,
      'customer.tier': 'basic',
    });
    const evaluation = evaluate(
      {
        all: [
          { fact: 'customer.city', op: '==', value: 'Eureka' },
          { fact: 'customer.tier', op: '==', value: 'basic' },
          { fact: 'event.kind', op: 'exists' },
        ],
      },
      facts,
    );
    expect(evaluation.matched).toBe(false);
    expect(annotateChecks(evaluation.checks, r!.outcomes)).toEqual([
      expect.objectContaining({ fact: 'customer.city', passed: false, outcome: 'absent' }),
      expect.objectContaining({ fact: 'customer.tier', passed: true, outcome: 'resolved' }),
      expect.objectContaining({ fact: 'event.kind', passed: false, outcome: 'unknown' }),
    ]);
  });
});

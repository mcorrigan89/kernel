import '../actors.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  EntitlementMiddleware,
  QueryBus,
  type CallerContext,
} from '../index.js';
import { captureEventBus } from '../testing/index.js';
import type { IEventBus } from '../events/event-bus.js';
import { EventSummarizerRegistry } from '../index.js';
import { auditModule } from './module.js';
import { AuditEventNotFound, memoryAuditReader, type AuditRow } from './reader.js';

const ORG = '00000000-0000-4000-8000-000000000001';

function row(over: Partial<AuditRow> & { id: string }): AuditRow {
  return {
    eventType: 'invoices.sent',
    occurredAt: new Date('2026-01-01T00:00:00Z'),
    actor: { type: 'user', userId: 'u1' },
    hop: 0,
    causationEventId: null,
    data: {},
    ...over,
  };
}

function setup(options?: Partial<Parameters<typeof auditModule>[0]>) {
  const kit = createMessageKit(z.object({ orgId: z.uuid() }));
  const reader = memoryAuditReader();
  const catalog = new Catalog();
  const buses = {
    commandBus: new CommandBus(catalog),
    queryBus: new QueryBus(catalog),
    eventBus: captureEventBus() as IEventBus,
  };
  buses.queryBus.use(new EntitlementMiddleware(catalog)); // permissions enforced like any app query
  const audit = auditModule({ kit, reader, ...options });
  composeModules(buses, [audit.module]);
  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u1' },
    grants: { modules: new Set(['audit']), permissions: new Set(['audit:read']) },
    identity: { orgId: ORG },
    hop: 0,
  };
  return { kit, reader, catalog, buses, audit, ctx };
}

describe('auditModule — the packaged-domain factory', () => {
  it('mints agent-exposed queries through the APP kit, with defaults and overrides', () => {
    const t = setup();
    const list = t.catalog.get('audit.list')!;
    expect(list).toMatchObject({
      kind: 'query',
      module: 'audit',
      permission: 'audit:read',
      agent: { expose: true, ruleAction: false },
    });
    expect(t.catalog.get('audit.explain')).toBeDefined();

    // a second app with different vocabulary — same factory, new classes
    const custom = setup({
      module: 'compliance',
      permission: 'compliance:read',
      names: { list: 'compliance.activity', explain: 'compliance.why' },
    });
    expect(custom.catalog.get('compliance.activity')!.permission).toBe('compliance:read');
    expect(custom.catalog.get('compliance.why')!.module).toBe('compliance');
  });

  it('entitlement + identity behave like any app message (the factory invariant)', async () => {
    const t = setup();
    // identity is injected by the bus — the reader sees it on the payload
    let seenPayload: Record<string, unknown> | undefined;
    const innerList = t.reader.list.bind(t.reader);
    t.reader.list = async (args, payload) => {
      seenPayload = payload;
      return innerList(args, payload);
    };
    const result = await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({}), t.ctx);
    expect(result.isOk()).toBe(true);
    expect(seenPayload).toMatchObject({ orgId: ORG }); // opaque tenancy, delivered

    const denied = await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({}), {
      ...t.ctx,
      grants: { modules: new Set(['audit']), permissions: new Set() },
    });
    expect(denied._unsafeUnwrapErr().code).toBe('kernel.permission_denied');
  });

  it('lists newest-first with a working cursor and filters', async () => {
    const t = setup();
    for (let i = 1; i <= 5; i++) {
      t.reader.rows.push(
        row({
          id: `e${i}`,
          occurredAt: new Date(2026, 0, i),
          eventType: i % 2 ? 'a.odd' : 'a.even',
        }),
      );
    }
    const page1 = (
      await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({ limit: 2 }), t.ctx)
    )._unsafeUnwrap();
    expect(page1.entries.map((entry) => entry.id)).toEqual(['e5', 'e4']);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = (
      await t.buses.queryBus.send(
        new t.audit.messages.AuditListQuery({ limit: 2, cursor: page1.nextCursor! }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(page2.entries.map((entry) => entry.id)).toEqual(['e3', 'e2']);

    const filtered = (
      await t.buses.queryBus.send(
        new t.audit.messages.AuditListQuery({ eventType: 'a.even' }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(filtered.entries.map((entry) => entry.id)).toEqual(['e4', 'e2']);
    expect(filtered.nextCursor).toBeNull();

    const garbage = (
      await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({ cursor: '!!!' }), t.ctx)
    )._unsafeUnwrap();
    expect(garbage.entries).toHaveLength(5); // malformed cursor → first page, never a 500
  });

  it('extendListInput: app filters survive parsing and reach the reader payload', async () => {
    const SUBJECT = '00000000-0000-4000-8000-00000000feed';
    const payloads: Record<string, unknown>[] = [];
    const t = setup({ extendListInput: { subjectId: z.uuid().optional() } });
    const inner = t.reader.list.bind(t.reader);
    t.reader.list = async (args, payload) => {
      payloads.push(payload);
      return inner(args, payload);
    };

    await t.buses.queryBus.send(
      new t.audit.messages.AuditListQuery({ subjectId: SUBJECT } as never),
      t.ctx,
    );
    // the app's filter AND the injected identity arrive together — the
    // reader scopes on both without the package interpreting either
    expect(payloads[0]).toMatchObject({ subjectId: SUBJECT, orgId: ORG });

    // without the option the same field is STRIPPED at parse time — the
    // silent-unfiltered-page failure extendListInput exists to prevent
    const bare = setup();
    const barePayloads: Record<string, unknown>[] = [];
    const bareInner = bare.reader.list.bind(bare.reader);
    bare.reader.list = async (args, payload) => {
      barePayloads.push(payload);
      return bareInner(args, payload);
    };
    await bare.buses.queryBus.send(
      new bare.audit.messages.AuditListQuery({ subjectId: SUBJECT } as never),
      bare.ctx,
    );
    expect(barePayloads[0]).not.toHaveProperty('subjectId');
  });

  it('explain walks causes to the root and consequences breadth-first with depth', async () => {
    const t = setup();
    // root e1 ← e2 ← TARGET e3; e3 caused e4 and e5; e4 caused e6
    t.reader.rows.push(
      row({ id: 'e1', hop: 0 }),
      row({ id: 'e2', hop: 1, causationEventId: 'e1', actor: { type: 'system', name: 's' } }),
      row({ id: 'e3', hop: 2, causationEventId: 'e2' }),
      row({ id: 'e4', hop: 3, causationEventId: 'e3', occurredAt: new Date('2026-01-02') }),
      row({ id: 'e5', hop: 3, causationEventId: 'e3', occurredAt: new Date('2026-01-03') }),
      row({ id: 'e6', hop: 4, causationEventId: 'e4' }),
    );
    const explained = (
      await t.buses.queryBus.send(new t.audit.messages.AuditExplainQuery({ eventId: 'e3' }), t.ctx)
    )._unsafeUnwrap();

    expect(explained.target.id).toBe('e3');
    expect(explained.causes.map((entry) => entry.id)).toEqual(['e2', 'e1']); // nearest first, to root
    expect(explained.consequences.map((entry) => [entry.id, entry.depth])).toEqual([
      ['e4', 1],
      ['e5', 1],
      ['e6', 2],
    ]);
    expect(explained.target.occurredAt).toMatch(/2026-01-01T/); // ISO strings at the DTO boundary

    const missing = await t.buses.queryBus.send(
      new t.audit.messages.AuditExplainQuery({ eventId: 'nope' }),
      t.ctx,
    );
    expect(missing._unsafeUnwrapErr()).toBeInstanceOf(AuditEventNotFound);
  });

  it('explain survives causation cycles and respects caps', async () => {
    const t = setup({ maxConsequenceDepth: 1, maxConsequences: 2 });
    // a corrupted log: e1 ⇄ e2 cycle; e1 causes c1..c3
    t.reader.rows.push(
      row({ id: 'e1', causationEventId: 'e2' }),
      row({ id: 'e2', causationEventId: 'e1' }),
      row({ id: 'c1', causationEventId: 'e1' }),
      row({ id: 'c2', causationEventId: 'e1', occurredAt: new Date('2026-01-02') }),
      row({ id: 'c3', causationEventId: 'e1', occurredAt: new Date('2026-01-03') }),
      row({ id: 'g1', causationEventId: 'c1' }), // below the depth cap
    );
    const explained = (
      await t.buses.queryBus.send(new t.audit.messages.AuditExplainQuery({ eventId: 'e1' }), t.ctx)
    )._unsafeUnwrap();
    expect(explained.causes.map((entry) => entry.id)).toEqual(['e2']); // cycle guard stops the walk
    expect(explained.consequences).toHaveLength(2); // total cap
    expect(explained.consequences.every((entry) => entry.depth === 1)).toBe(true); // depth cap
  });

  it('calling the factory twice trips the duplicate-name protection at compose time', () => {
    const t = setup();
    const again = auditModule({ kit: t.kit, reader: t.reader });
    expect(() => composeModules(t.buses, [again.module])).toThrow(/already registered|duplicate/);
  });
});

describe('audit list — totals and date bounds', () => {
  it('carries total when the reader counts, null when it cannot', async () => {
    const t = setup();
    for (let i = 1; i <= 5; i++) {
      t.reader.rows.push(row({ id: `e${i}`, occurredAt: new Date(2026, 0, i) }));
    }
    const page = (
      await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({ limit: 2 }), t.ctx)
    )._unsafeUnwrap();
    expect(page.entries).toHaveLength(2);
    expect(page.total).toBe(5); // the FULL match count, not the page size

    const uncounting = setup();
    delete (uncounting.reader as { count?: unknown }).count;
    uncounting.reader.rows.push(row({ id: 'e1' }));
    const noTotal = (
      await uncounting.buses.queryBus.send(
        new uncounting.audit.messages.AuditListQuery({}),
        uncounting.ctx,
      )
    )._unsafeUnwrap();
    expect(noTotal.total).toBeNull(); // the package never guesses a count
  });

  it('from/to are whole UTC days — to inclusive, converted to an exclusive bound', async () => {
    const t = setup();
    t.reader.rows.push(
      row({ id: 'early', occurredAt: new Date('2026-01-01T05:00:00Z') }),
      row({ id: 'mid', occurredAt: new Date('2026-01-02T12:00:00Z') }),
      row({ id: 'edge', occurredAt: new Date('2026-01-03T23:59:59Z') }), // last second of `to`
      row({ id: 'late', occurredAt: new Date('2026-01-04T00:00:00Z') }),
    );
    const page = (
      await t.buses.queryBus.send(
        new t.audit.messages.AuditListQuery({ from: '2026-01-02', to: '2026-01-03' }),
        t.ctx,
      )
    )._unsafeUnwrap();
    expect(page.entries.map((entry) => entry.id)).toEqual(['edge', 'mid']);
    expect(page.total).toBe(2); // total honors the same bounds
  });
});

describe('audit enrichment — the app decorates, the package orchestrates', () => {
  const withEnrich = () =>
    setup({
      extendEntryDTO: { actorLabel: z.string().optional() },
      enrich: async (rows, payload) => {
        // one BATCH call per response — the app resolves display data here
        expect(payload).toMatchObject({ orgId: ORG }); // identity reaches enrich too
        return new Map(
          rows.map((r) => [
            r.id,
            {
              actorLabel: `label:${String(r.actor['userId'] ?? r.actor.type)}`,
              ...(r.eventType === 'invoices.sent' ? { summary: 'enriched summary' } : {}),
            },
          ]),
        );
      },
    });

  it('list entries carry the extras, and enrich may override summary', async () => {
    const t = withEnrich();
    t.reader.rows.push(row({ id: 'e1' }));
    const page = (
      await t.buses.queryBus.send(new t.audit.messages.AuditListQuery({}), t.ctx)
    )._unsafeUnwrap();
    const entry = page.entries[0] as (typeof page.entries)[number] & { actorLabel?: string };
    expect(entry.actorLabel).toBe('label:u1');
    expect(entry.summary).toBe('enriched summary'); // extras merge OVER the base
  });

  it('explain decorates target, causes, and consequences alike', async () => {
    const t = withEnrich();
    t.reader.rows.push(
      row({ id: 'e1' }),
      row({ id: 'e2', causationEventId: 'e1', actor: { type: 'system', name: 's' } }),
      row({ id: 'e3', causationEventId: 'e2' }),
    );
    const explained = (
      await t.buses.queryBus.send(new t.audit.messages.AuditExplainQuery({ eventId: 'e2' }), t.ctx)
    )._unsafeUnwrap();
    const label = (entry: object) => (entry as { actorLabel?: string }).actorLabel;
    expect(label(explained.target)).toBe('label:system');
    expect(label(explained.causes[0]!)).toBe('label:u1');
    expect(label(explained.consequences[0]!)).toBe('label:u1');
    expect(explained.consequences[0]!.depth).toBe(1); // depth survives decoration
  });
});

describe('audit.event_types — minted iff the reader can answer', () => {
  it('exists with an eventTypes() reader and returns the distinct sorted types', async () => {
    const t = setup();
    t.reader.rows.push(
      row({ id: 'e1', eventType: 'b.two' }),
      row({ id: 'e2', eventType: 'a.one' }),
    );
    expect(t.catalog.get('audit.event_types')).toBeDefined();
    const types = (
      await t.buses.queryBus.send(new t.audit.messages.AuditEventTypesQuery!({}), t.ctx)
    )._unsafeUnwrap();
    expect(types).toEqual(['a.one', 'b.two']);
  });

  it('is absent — not erroring — when the reader lacks eventTypes()', () => {
    const kit = createMessageKit(z.object({ orgId: z.uuid() }));
    const reader = memoryAuditReader();
    delete (reader as { eventTypes?: unknown }).eventTypes;
    const catalog = new Catalog();
    const buses = {
      commandBus: new CommandBus(catalog),
      queryBus: new QueryBus(catalog),
      eventBus: captureEventBus() as IEventBus,
    };
    const audit = auditModule({ kit, reader });
    composeModules(buses, [audit.module]);
    expect(catalog.get('audit.event_types')).toBeUndefined();
    expect(audit.messages.AuditEventTypesQuery).toBeUndefined();
  });
});

describe('audit summaries', () => {
  it('entries carry a summary — from the registry when provided, the event type otherwise', async () => {
    const bare = setup();
    bare.reader.rows.push(row({ id: 'e1', data: { invoiceId: 'INV-1' } }));
    const plain = (
      await bare.buses.queryBus.send(new bare.audit.messages.AuditListQuery({}), bare.ctx)
    )._unsafeUnwrap();
    expect(plain.entries[0]!.summary).toBe('invoices.sent'); // fallback

    const summaries = new EventSummarizerRegistry().register({
      'invoices.sent': (payload) => `Invoice ${payload['invoiceId']} sent`,
    });
    const described = setup({ summarizer: summaries });
    described.reader.rows.push(row({ id: 'e1', data: { invoiceId: 'INV-1' } }));
    const page = (
      await described.buses.queryBus.send(
        new described.audit.messages.AuditListQuery({}),
        described.ctx,
      )
    )._unsafeUnwrap();
    expect(page.entries[0]!.summary).toBe('Invoice INV-1 sent');
  });
});

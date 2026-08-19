import './actors.js';
import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  EventSummarizerRegistry,
  CommandBus,
  composeModules,
  createMessageKit,
  defineEvent,
  defineModule,
  DomainError,
  QueryBus,
  type CallerContext,
  type IEventBus,
} from './index.js';
import { captureEventBus } from './testing/index.js';

const { command, query } = createMessageKit(z.object({ orgId: z.uuid() }));
const ORG = '00000000-0000-4000-8000-000000000001';

const dto = z.object({ n: z.int() });
class DoubleCommand extends command({
  name: 'math.double',
  module: 'math',
  description: 'x',
  input: dto,
  output: dto,
}) {}
class ReadQuery extends query({
  name: 'math.read',
  module: 'math',
  description: 'x',
  input: z.object({}),
  output: dto,
}) {}
class Happened extends defineEvent<{ n: number }>('math.happened') {}

interface Deps {
  base: number;
  log: string[];
}

const mathModule = defineModule<Deps>('math', (m) => {
  m.command(DoubleCommand, (d) => ({
    async handle(msg) {
      return ok({ n: msg.payload.n * 2 + d.base });
    },
  }));
  m.query(ReadQuery, (d) => ({
    async handle() {
      return ok({ n: d.base });
    },
  }));
  m.on(Happened, 'math-watcher', (d) => ({ handle: (e) => void d.log.push(`saw ${e.data.n}`) }));
});

function setup() {
  const catalog = new Catalog();
  const buses = {
    commandBus: new CommandBus(catalog),
    queryBus: new QueryBus(catalog),
    eventBus: captureEventBus() as IEventBus,
  };
  const deps: Deps = { base: 100, log: [] };
  const ctx: CallerContext = {
    requestId: 'r',
    transport: 'test',
    actor: { type: 'user', userId: 'u' },
    grants: { modules: new Set(['math']), permissions: new Set() },
    identity: { orgId: ORG },
    hop: 0,
  };
  return { catalog, buses, deps, ctx };
}

describe('defineModule / composeModules', () => {
  it('one call wires commands, queries, and NAMED subscriptions', async () => {
    const t = setup();
    composeModules(t.buses, t.deps, [mathModule]);

    const doubled = await t.buses.commandBus.send(new DoubleCommand({ n: 5 }), t.ctx);
    expect(doubled._unsafeUnwrap()).toEqual({ n: 110 }); // deps reached the handler
    const read = await t.buses.queryBus.send(new ReadQuery({}), t.ctx);
    expect(read._unsafeUnwrap()).toEqual({ n: 100 });

    await t.buses.eventBus.deliver([
      { event: new Happened({ n: 7 }), meta: { actor: { type: 'system', name: 's' }, hop: 0 } },
    ]);
    expect(t.deps.log).toEqual(['saw 7']);
  });

  it('handler factories are lazy — nothing constructs until first dispatch', () => {
    const t = setup();
    let constructed = 0;
    const lazyModule = defineModule<Deps>('lazy', (m) => {
      m.command(DoubleCommand, () => {
        constructed += 1;
        return {
          async handle(msg) {
            return ok({ n: msg.payload.n });
          },
        };
      });
    });
    composeModules(t.buses, t.deps, [lazyModule]);
    expect(constructed).toBe(0); // compose wired it; dispatch will construct it
  });

  it('duplicate module names throw; wiring errors name their module', () => {
    const t = setup();
    expect(() => composeModules(t.buses, t.deps, [mathModule, mathModule])).toThrow(
      /duplicate module name 'math'/,
    );

    const t2 = setup();
    const clashing = defineModule<Deps>('clash', (m) => {
      m.command(DoubleCommand, () => ({
        async handle(msg) {
          return ok({ n: msg.payload.n });
        },
      }));
    });
    composeModules(t2.buses, t2.deps, [clashing]);
    const again = defineModule<Deps>('clash-2', (m) => {
      m.command(DoubleCommand, () => ({
        async handle(msg) {
          return ok({ n: msg.payload.n });
        },
      }));
    });
    expect(() => composeModules(t2.buses, t2.deps, [again])).toThrow(
      /module 'clash-2': bus: handler already registered/,
    );
  });

  it('handler result types are checked against the message output', () => {
    // type-level: a wrong Ok shape fails to compile — encoded as @ts-expect-error
    defineModule<Deps>('typed', (m) => {
      m.command(DoubleCommand, () => ({
        // @ts-expect-error — { wrong: string } is not the declared output shape
        async handle() {
          return ok({ wrong: 'shape' });
        },
      }));
    });
    // DomainError errs are fine
    class Nope extends DomainError {
      readonly code = 'math.nope';
      readonly kind = 'conflict' as const;
      readonly userMessage = 'x';
    }
    defineModule<Deps>('typed-2', (m) => {
      m.command(DoubleCommand, () => ({
        async handle() {
          return err(new Nope('no'));
        },
      }));
    });
    expect(true).toBe(true);
  });
});

describe('m.summaries — event descriptions for audit surfaces', () => {
  const summariesModule = defineModule<Deps>('described', (m) => {
    m.summaries({ 'math.happened': (payload) => `n became ${payload['n']}` });
  });

  it('registers into a composed registry', () => {
    const t = setup();
    const summaries = new EventSummarizerRegistry();
    composeModules({ ...t.buses, summaries }, t.deps, [summariesModule]);
    expect(summaries.describe('math.happened', { n: 7 })).toBe('n became 7');
  });

  it('is silently dropped when no registry is composed — modules stay portable', () => {
    const t = setup();
    expect(() => composeModules(t.buses, t.deps, [summariesModule])).not.toThrow();
  });
});

import '../actors.js';
import { describe, expect, it } from 'vitest';
import { ok } from 'neverthrow';
import { z } from 'zod';
import {
  Catalog,
  CommandBus,
  composeModules,
  createMessageKit,
  defineModule,
  QueryBus,
} from '../index.js';
import { captureEventBus } from '../testing/index.js';
import type { IEventBus } from '../events/event-bus.js';
import { SurfaceRegistry, surfaceProblems } from './surface.js';

// ── a two-surface app: invoice settings (org) and reminder rules (per plan) ──

const kit = createMessageKit(z.object({ orgId: z.uuid() }));

const settings = z.object({ currency: z.string(), netDays: z.int() });
const reminders = z.array(z.object({ name: z.string(), afterDays: z.int() }));

class SettingsQuery extends kit.query({
  name: 'billing.settings',
  module: 'billing',
  description: 'read settings',
  input: z.object({}),
  output: settings,
}) {}
class SaveSettingsCommand extends kit.command({
  name: 'billing.save_settings',
  module: 'billing',
  description: 'write settings',
  input: settings,
  output: settings,
}) {}
class RemindersQuery extends kit.query({
  name: 'billing.reminders',
  module: 'billing',
  description: 'read reminders',
  input: z.object({ plan: z.string() }),
  output: reminders,
}) {}
class SaveRemindersCommand extends kit.command({
  name: 'billing.save_reminders',
  module: 'billing',
  description: 'write reminders',
  input: z.object({ plan: z.string(), reminders }),
  output: reminders,
}) {}
class ActivatePlanCommand extends kit.command({
  name: 'billing.activate_plan',
  module: 'billing',
  description: 'a companion write',
  input: z.object({ plan: z.string() }),
  output: z.object({ ok: z.boolean() }),
}) {}
class SendInvoiceCommand extends kit.command({
  name: 'billing.send_invoice',
  module: 'billing',
  description: 'NOT configuration — casework',
  input: z.object({ invoiceId: z.string() }),
  output: z.object({ sent: z.boolean() }),
}) {}

const noop = () => ({ handle: async () => ok({} as never) });

function billingModule(
  overrides: {
    reminders?: Partial<Parameters<SurfaceRegistry['declare']>[0]>;
    configModules?: string[];
    skipReminderSurface?: boolean;
  } = {},
) {
  return defineModule('billing', (m) => {
    m.query(SettingsQuery, noop);
    m.command(SaveSettingsCommand, noop);
    m.query(RemindersQuery, noop);
    m.command(SaveRemindersCommand, noop);
    m.command(ActivatePlanCommand, noop);
    m.configSurface({
      key: 'settings',
      scope: 'org',
      read: SettingsQuery,
      write: SaveSettingsCommand,
      schema: settings,
      select: (out) => out as z.output<typeof settings>,
      hint: 'Currency and payment terms.',
      evaluator: (doc) => doc,
      toWrite: () => [],
    });
    if (!overrides.skipReminderSurface) {
      m.configSurface({
        key: 'reminders',
        scope: 'plan',
        read: RemindersQuery,
        write: SaveRemindersCommand,
        alsoWrites: [ActivatePlanCommand],
        schema: reminders,
        select: (out) => out as z.output<typeof reminders>,
        keyOf: (item) => (item as { name: string }).name,
        dependsOn: ['settings'],
        hint: 'Reminders sent N days after the due date.',
        evaluator: (doc, facts) =>
          (doc as z.output<typeof reminders>).filter(
            (r) => r.afterDays <= Number(facts['daysOverdue']),
          ),
        toWrite: () => [],
        ...overrides.reminders,
      });
    }
  });
}

function compose(
  module = billingModule(),
  registry = new SurfaceRegistry({ configModules: ['billing'] }),
  extra: Parameters<typeof defineModule>[1] = () => {},
) {
  const catalog = new Catalog();
  const buses = {
    commandBus: new CommandBus(catalog),
    queryBus: new QueryBus(catalog),
    eventBus: captureEventBus() as IEventBus,
    catalog,
    surfaces: registry,
  };
  composeModules(buses, [module, defineModule('extra', extra)]);
  return { registry, catalog };
}

describe('config surfaces — the declaration and the boot check', () => {
  it('collects declarations into the composed registry, in dependency order', () => {
    const { registry } = compose();
    expect(registry.ordered().map((s) => s.key)).toEqual(['settings', 'reminders']);
    expect(registry.forScope('plan').map((s) => s.key)).toEqual(['reminders']);
    expect(registry.get('reminders')?.dependsOn).toEqual(['settings']);
  });

  it('is silently dropped when no registry is composed — packaged domains never force adoption', () => {
    const catalog = new Catalog();
    const buses = {
      commandBus: new CommandBus(catalog),
      queryBus: new QueryBus(catalog),
      eventBus: captureEventBus() as IEventBus,
      catalog,
    };
    expect(() => composeModules(buses, [billingModule()])).not.toThrow();
  });

  it('a config-owning command that no surface writes stops the boot, naming it', () => {
    expect(() => compose(billingModule({ skipReminderSurface: true }))).toThrow(
      /'billing.save_reminders' writes tenant config \(module 'billing'\) but belongs to no config surface/,
    );
    // companions declared via alsoWrites are accounted for; casework commands
    // in a NON-config module are nobody's business
    expect(() =>
      compose(billingModule(), new SurfaceRegistry({ configModules: ['billing'] }), (m) => {
        class OtherCommand extends kit.command({
          name: 'ops.reindex',
          module: 'ops',
          description: 'x',
          input: z.object({}),
          output: z.object({}),
        }) {}
        m.command(OtherCommand, noop);
      }),
    ).not.toThrow();
  });

  it('a casework command in a config module is an orphan unless exempted by name; namespaces work too', () => {
    expect(() =>
      compose(billingModule(), undefined, (m) => m.command(SendInvoiceCommand, noop)),
    ).toThrow(/'billing.send_invoice' writes tenant config/);
    expect(() =>
      compose(
        billingModule(),
        new SurfaceRegistry({ configModules: ['billing'], exempt: ['billing.send_invoice'] }),
        (m) => m.command(SendInvoiceCommand, noop),
      ),
    ).not.toThrow();
    // a mixed module: own config by catalog NAMESPACE instead
    const byNamespace = new SurfaceRegistry({ configNamespaces: ['settings'] });
    expect(byNamespace.ownsConfig({ name: 'settings.save', module: 'billing' })).toBe(true);
    expect(byNamespace.ownsConfig({ name: 'billing.send_invoice', module: 'billing' })).toBe(false);
  });

  it('an unregistered read or write, a missing evaluator, an unknown dependency, and a cycle are all named', () => {
    class UnregisteredQuery extends kit.query({
      name: 'billing.nope',
      module: 'billing',
      description: 'x',
      input: z.object({}),
      output: z.object({}),
    }) {}
    const registry = new SurfaceRegistry();
    registry
      .declare({
        key: 'a',
        scope: 'org',
        read: UnregisteredQuery,
        write: SaveSettingsCommand,
        schema: settings,
        select: () => undefined,
        hint: 'x',
        dependsOn: ['b', 'ghost'],
      })
      .declare({
        key: 'b',
        scope: 'org',
        read: SettingsQuery,
        write: SaveSettingsCommand,
        schema: settings,
        select: () => undefined,
        hint: 'x',
        dependsOn: ['a'],
        testable: false,
      });
    const catalog = new Catalog();
    const commandBus = new CommandBus(catalog);
    const queryBus = new QueryBus(catalog);
    queryBus.register(SettingsQuery, noop);
    commandBus.register(SaveSettingsCommand, noop);
    const problems = surfaceProblems(registry.crossCheck(catalog));
    expect(problems).toEqual([
      "surface 'a': read 'billing.nope' is not a registered query",
      "surface 'a' is testable but declares no evaluator (or set testable: false)",
      "surface 'a' depends on undeclared surface 'ghost'",
      'dependency cycle a → b → a',
      "surface 'a' declares no toWrite — it can be planned but never applied",
      "surface 'b' declares no toWrite — it can be planned but never applied",
    ]);
    expect(() => registry.ordered()).toThrow(/dependency cycle/);
    expect(() => registry.declare({ ...registry.get('a')! })).toThrow(/declared twice/);
  });
});

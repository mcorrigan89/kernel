// ═══ Modules: registration as declaration, composed in one call ═════════════
//
// A domain exports ONE wiring value; the composition root composes them:
//
//   export const invoicesModule = defineModule<AppDeps>('invoices', (m) => {
//     m.command(SendInvoiceCommand, (d) => new SendInvoiceHandler(d));
//     m.query(GetInvoiceQuery, (d) => new GetInvoiceHandler(d));
//     m.on(InvoiceSentEvent, 'receipt-issuer', (d) => receiptIssuer(d));
//   });
//
//   composeModules({ commandBus, queryBus, eventBus }, deps, [invoicesModule]);
//
// Why this shape and not the alternatives:
//   · registration stays an EXPLICIT CALL with visible order (side-effect
//     imports register in module-evaluation order and fail at runtime when
//     something dispatches first)
//   · subscriptions live WITH their domain and carry the stable name the
//     durable bus requires — the same m.on() works on both buses
//   · handler factories stay lazy (constructed on first dispatch), deps are
//     typed once, and wiring mistakes are compile errors
//   · no magic: no decorators (which are side-effect imports in costume), no
//     filesystem scanning — the composition root still imports one value per
//     domain, because in JS something must.

import type { CommandBus, IMessageHandler, QueryBus } from './bus.js';
import type { IEventBus, IEventHandler } from './events/event-bus.js';
import type { EventSummarizer, EventSummarizerRegistry } from './events/summarizer.js';
import type { Catalog } from './catalog.js';
import type { EntitlementRegistry } from './entitlements.js';
import type { DomainEventLike, EventClass } from './events/event.js';
import type { MessageClass } from './messages.js';

type ResultOfMessage<C extends MessageClass> = NonNullable<InstanceType<C>['_result']>;

/** What a module's build function wires against. Factories receive the
 *  app-wide deps and run lazily — a handler is constructed on first
 *  dispatch, a subscriber at compose time (it must exist to subscribe). */
export interface ModuleWiring<TDeps> {
  command<C extends MessageClass & { messageKind: 'command' }>(
    ctor: C,
    factory: (deps: TDeps) => IMessageHandler<InstanceType<C>, ResultOfMessage<C>>,
  ): void;
  query<C extends MessageClass & { messageKind: 'query' }>(
    ctor: C,
    factory: (deps: TDeps) => IMessageHandler<InstanceType<C>, ResultOfMessage<C>>,
  ): void;
  /** subscribe with the stable name the durable bus tracks deliveries by —
   *  the in-memory bus ignores it, so modules are portable across both */
  on<TEvent extends DomainEventLike>(
    event: EventClass<TEvent>,
    name: string,
    factory: (deps: TDeps) => IEventHandler<TEvent>,
  ): void;
  /** wildcard subscription (engines that filter themselves) */
  onAll(name: string, factory: (deps: TDeps) => IEventHandler): void;
  /** one-line human descriptions of THIS domain's events, for audit
   *  surfaces. Registered iff the composition provides a summarizer
   *  registry; silently dropped otherwise (presentation data — a module
   *  must not force apps to care about it). */
  summaries(map: Record<string, EventSummarizer>): void;
  /** THIS domain's authority vocabulary: its module key, its permissions,
   *  and (app modules only — packaged domains never know your roles) its
   *  baseline role grants. Silently dropped without a composed registry. */
  entitlements(declare: (registry: EntitlementRegistry) => void): void;
}

export interface ModuleBuses {
  commandBus: CommandBus;
  queryBus: QueryBus;
  eventBus: IEventBus;
  /** optional — compose one to collect modules' event summaries (audit) */
  summaries?: EventSummarizerRegistry | undefined;
  /** optional — compose one to collect modules' authority declarations;
   *  with `catalog` also present, composeModules cross-checks every
   *  message's module/permission against it and THROWS on unknowns */
  entitlements?: EntitlementRegistry | undefined;
  /** optional — enables the compose-time entitlement cross-check */
  catalog?: Catalog | undefined;
}

export interface KernelModule<TDeps> {
  readonly name: string;
  wire(buses: ModuleBuses, deps: TDeps): void;
}

export function defineModule<TDeps>(
  name: string,
  build: (m: ModuleWiring<TDeps>) => void,
): KernelModule<TDeps> {
  return {
    name,
    wire(buses, deps) {
      const wiring: ModuleWiring<TDeps> = {
        command: (ctor, factory) =>
          buses.commandBus.register(ctor, () => factory(deps) as IMessageHandler<never, unknown>),
        query: (ctor, factory) =>
          buses.queryBus.register(ctor, () => factory(deps) as IMessageHandler<never, unknown>),
        on: (event, subscriberName, factory) =>
          buses.eventBus.subscribe(event, factory(deps), { name: subscriberName }),
        onAll: (subscriberName, factory) =>
          buses.eventBus.subscribeAll(factory(deps), { name: subscriberName }),
        summaries: (map) => buses.summaries?.register(map),
        entitlements: (declare) => {
          if (buses.entitlements) declare(buses.entitlements);
        },
      };
      try {
        build(wiring);
      } catch (error) {
        // wiring failures name their module — "module 'invoices': bus:
        // handler already registered for 'invoices.send'"
        throw new Error(
          `module '${name}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

/** The composition root's one call: wire every module, in the order given,
 *  before anything dispatches. Duplicate module names throw — two modules
 *  claiming one name is a wiring bug, not a merge. */
export function composeModules<TDeps>(
  buses: ModuleBuses,
  deps: TDeps,
  modules: KernelModule<TDeps>[],
): void {
  const seen = new Set<string>();
  for (const mod of modules) {
    if (seen.has(mod.name)) {
      throw new Error(`composeModules: duplicate module name '${mod.name}'`);
    }
    seen.add(mod.name);
    mod.wire(buses, deps);
  }

  // the authority cross-check: a message referencing an undeclared
  // permission/module would be PERMANENTLY UNCALLABLE (no grants will ever
  // contain the typo) — stop the boot with the misspelling named, the same
  // wiring-is-correct-or-nothing-boots guarantee registration already has.
  // (Unused declarations are NOT errors — read registry.crossCheck() to
  // report drift.)
  if (buses.entitlements && buses.catalog) {
    const report = buses.entitlements.crossCheck(buses.catalog);
    const problems = [
      ...report.unknownPermissions.map(
        (p) => `'${p.message}' requires undeclared permission '${p.permission}'`,
      ),
      ...report.unknownModules.map(
        (m) => `'${m.message}' keyed to undeclared module '${m.module}'`,
      ),
    ];
    if (problems.length > 0) {
      throw new Error(
        `composeModules: entitlement vocabulary check failed:\n  ${problems.join('\n  ')}`,
      );
    }
  }
}

// ═══ Modules: registration as declaration, composed in one call ═════════════
//
// A domain ships a FACTORY: a plain function that takes the domain's typed
// dependencies, builds its services, and returns its module (plus any seams
// sibling domains consume). Handler factories CLOSE OVER those locals —
// function application is the dependency injection, checked by the compiler:
//
//   export function invoicesModule(deps: { db: Db; mailer: Mailer }) {
//     const repository = new InvoiceRepository(deps.db);
//     return {
//       module: defineModule('invoices', (m) => {
//         m.command(SendInvoiceCommand, () => new SendInvoiceHandler(repository, deps.mailer));
//         m.query(GetInvoiceQuery, () => new GetInvoiceHandler(repository));
//         m.on(InvoiceSentEvent, 'receipt-issuer', () => receiptIssuer(deps.mailer));
//       }),
//       repository, // a seam a sibling domain's factory can take as an argument
//     };
//   }
//
//   const invoices = invoicesModule({ db, mailer });
//   composeModules({ commandBus, queryBus, eventBus }, [invoices.module]);
//
// There is deliberately NO shared deps bag and NO container:
//   · a bag is a god-object every module compiles against — deleting one
//     capability's dependency breaks modules that never used it; factory
//     arguments keep each module's dependency surface exactly its own
//   · a bag is built BEFORE modules run, so it cannot express what factories
//     do naturally: one module PRODUCING a seam another consumes
//   · a container trades compile-time wiring errors for runtime resolution
//     errors — the buses already are the app's container (message = token,
//     register = bind, compose = the module step, boot cross-check = the
//     validation), constructed the moment something needs a second one
//
// Why this shape and not the alternatives:
//   · registration stays an EXPLICIT CALL with visible order (side-effect
//     imports register in module-evaluation order and fail at runtime when
//     something dispatches first)
//   · subscriptions live WITH their domain and carry the stable name the
//     durable bus requires — the same m.on() works on both buses
//   · handler factories stay lazy (constructed on first dispatch), deps are
//     typed at the factory boundary, and wiring mistakes are compile errors
//   · no magic: no decorators (which are side-effect imports in costume), no
//     filesystem scanning — the composition root still imports one value per
//     domain, because in JS something must.

import type { CommandBus, IMessageHandler, QueryBus } from './bus.js';
import type { IEventBus, IEventHandler } from './events/event-bus.js';
import type { EventSummarizer, EventSummarizerRegistry } from './events/summarizer.js';
import type { Catalog } from './catalog.js';
import type { EntitlementRegistry } from './entitlements.js';
import { surfaceProblems, type ConfigSurface, type SurfaceRegistry } from './blueprints/surface.js';
import type { DomainEventLike, EventClass } from './events/event.js';
import type { MessageClass } from './messages.js';

type ResultOfMessage<C extends MessageClass> = NonNullable<InstanceType<C>['_result']>;

/** What a module's build function wires against. Factories close over the
 *  module factory's dependencies and run lazily — a handler is constructed
 *  on first dispatch, a subscriber at compose time (it must exist to
 *  subscribe). */
export interface ModuleWiring {
  command<C extends MessageClass & { messageKind: 'command' }>(
    ctor: C,
    factory: () => IMessageHandler<InstanceType<C>, ResultOfMessage<C>>,
  ): void;
  query<C extends MessageClass & { messageKind: 'query' }>(
    ctor: C,
    factory: () => IMessageHandler<InstanceType<C>, ResultOfMessage<C>>,
  ): void;
  /** subscribe with the stable name the durable bus tracks deliveries by —
   *  the in-memory bus ignores it, so modules are portable across both */
  on<TEvent extends DomainEventLike>(
    event: EventClass<TEvent>,
    name: string,
    factory: () => IEventHandler<TEvent>,
  ): void;
  /** wildcard subscription (engines that filter themselves) */
  onAll(name: string, factory: () => IEventHandler): void;
  /** one-line human descriptions of THIS domain's events, for audit
   *  surfaces. Registered iff the composition provides a summarizer
   *  registry; silently dropped otherwise (presentation data — a module
   *  must not force apps to care about it). */
  summaries(map: Record<string, EventSummarizer>): void;
  /** THIS domain's authority vocabulary: its module key, its permissions,
   *  and (app modules only — packaged domains never know your roles) its
   *  baseline role grants. Silently dropped without a composed registry. */
  entitlements(declare: (registry: EntitlementRegistry) => void): void;
  /** THIS domain's tenant configuration as a desired-state document — what
   *  blueprints, plans, rendered specs and the assistant's editing tools
   *  derive from (blueprints/surface.ts). Silently dropped without a
   *  composed SurfaceRegistry; with one AND a catalog, composeModules
   *  cross-checks every declaration and every config-owning command. */
  configSurface<T>(surface: ConfigSurface<T>): void;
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
  /** optional — compose one to collect modules' config surfaces; with
   *  `catalog` also present, composeModules cross-checks them and THROWS */
  surfaces?: SurfaceRegistry | undefined;
}

export interface KernelModule {
  readonly name: string;
  wire(buses: ModuleBuses): void;
}

export function defineModule(name: string, build: (m: ModuleWiring) => void): KernelModule {
  return {
    name,
    wire(buses) {
      const wiring: ModuleWiring = {
        command: (ctor, factory) =>
          buses.commandBus.register(ctor, () => factory() as IMessageHandler<never, unknown>),
        query: (ctor, factory) =>
          buses.queryBus.register(ctor, () => factory() as IMessageHandler<never, unknown>),
        on: (event, subscriberName, factory) =>
          buses.eventBus.subscribe(event, factory(), { name: subscriberName }),
        onAll: (subscriberName, factory) =>
          buses.eventBus.subscribeAll(factory(), { name: subscriberName }),
        summaries: (map) => buses.summaries?.register(map),
        entitlements: (declare) => {
          if (buses.entitlements) declare(buses.entitlements);
        },
        configSurface: (surface) => {
          buses.surfaces?.declare(surface);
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
export function composeModules(buses: ModuleBuses, modules: KernelModule[]): void {
  const seen = new Set<string>();
  for (const mod of modules) {
    if (seen.has(mod.name)) {
      throw new Error(`composeModules: duplicate module name '${mod.name}'`);
    }
    seen.add(mod.name);
    mod.wire(buses);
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

  // the config-surface cross-check: a surface whose read/write isn't
  // registered can never be planned or applied; a config-owning command
  // outside every surface is configuration that blueprints would silently
  // miss. Both stop the boot with the surface or message named.
  if (buses.surfaces && buses.catalog) {
    const problems = surfaceProblems(buses.surfaces.crossCheck(buses.catalog));
    if (problems.length > 0) {
      throw new Error(`composeModules: config surface check failed:\n  ${problems.join('\n  ')}`);
    }
  }
}

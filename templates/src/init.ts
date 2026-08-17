// The composition root — the whole system diagram, wired once, before
// anything dispatches. `kernel add domain` inserts below the markers; keep
// them (or add modules to the list by hand).
import {
  Catalog,
  CommandBus,
  composeModules,
  EntitlementMiddleware,
  InMemoryEventBus,
  LoggingMiddleware,
  QueryBus,
  TransactionMiddleware,
} from '@mcorrigan89/kernel';
import { logWriter, rootClient, runner, txStorage } from './db.js';
import type { AppDeps } from './deps.js';
import { logger, onSubscriberError } from './logging.js';
// kernel:module-imports (do not remove — `kernel add domain` inserts here)
import { widgetsModule } from './domains/widgets/module.js';

export const catalog = new Catalog();
export const commandBus = new CommandBus(catalog);
export const queryBus = new QueryBus(catalog);
export const eventBus = new InMemoryEventBus({
  logWriter,
  rootClient,
  txBuffer: txStorage,
  onError: onSubscriberError,
});

commandBus.use(
  new LoggingMiddleware(logger),        // outermost: sees everything, incl. denials
  new EntitlementMiddleware(catalog),   // deny before paying for a transaction
  new TransactionMiddleware(runner, txStorage, eventBus),
);
queryBus.use(new LoggingMiddleware(logger), new EntitlementMiddleware(catalog));

const deps: AppDeps = { commandBus, eventBus };

composeModules({ commandBus, queryBus, eventBus }, deps, [
  // kernel:modules (do not remove — `kernel add domain` inserts here)
  widgetsModule,
]);

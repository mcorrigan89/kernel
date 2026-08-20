// @mcorrigan89/kernel — a CQRS + event kernel, domain-blind by construction.
//
// The consumer's map:
//   createMessageKit(identity)  → your command()/query() definers
//   Catalog + CommandBus/QueryBus + use(logging, entitlement, transaction)
//   createTxStorage<YourTx>()   → the ambient-transaction store
//   InMemoryEventBus + YOUR EventLogWriter (~20 lines, the one adapter)
//   BaseEntity / TrackedChild / syncChildren / defineEvent
//   DomainError + ErrorKind     → failures as values, three audiences
//
// See README for the end-to-end wiring example.

export {
  createMessageKit,
  type AgentExposure,
  // DefinedMessage/MessageInstance/MessageKit are what consumers' DECLARATION
  // EMIT must name for `class X extends command({...})` — they must be
  // reachable from the package root or symlinked installs (pnpm) hit TS2883
  // 'cannot be named / not portable'.
  type DefinedMessage,
  type ICommand,
  type IQuery,
  type Message,
  type MessageClass,
  type MessageDef,
  type MessageInstance,
  type MessageKit,
  type WithRequiredIdentity,
  type ResultOf,
} from './messages.js';
export { Catalog, type CatalogEntry } from './catalog.js';
export { CommandBus, QueryBus, type IMessageHandler } from './bus.js';
export {
  callerContext,
  isResult,
  reactionContext,
  type Actor,
  type ActorRegistry,
  type CallerContext,
  type Grants,
  type IBusMiddleware,
  type Next,
} from './context.js';
export { LoggingMiddleware, type LoggerLike } from './middleware/logging.js';
export {
  EntitlementMiddleware,
  type DenialDisclosure,
  type EntitlementMiddlewareOptions,
} from './middleware/entitlement.js';
export {
  TransactionMiddleware,
  type TransactionOptions,
  type TransactionRunner,
} from './middleware/transaction.js';
export {
  pgEventLogWriter,
  type PgEventLogColumns,
  type PgEventLogWriterOptions,
} from './adapters/event-log.js';
export {
  callbackTransactions,
  drizzleTransactions,
  pgTransactions,
  prismaTransactions,
  type DrizzleLikeDatabase,
  type DrizzleTxConfigLike,
  type PgClientLike,
  type PgPoolLike,
  type PrismaLikeClient,
} from './adapters/transactions.js';
export {
  DuplicateOperationError,
  IdempotencyMiddleware,
  isDuplicateOperation,
  type IdempotencyStore,
} from './middleware/idempotency.js';
export { pgIdempotencyStore, type PgIdempotencyStoreOptions } from './adapters/idempotency.js';
export { createTxStorage, type TxStorage, type TxStore } from './middleware/tx-storage.js';
export { defineEvent, type DomainEventLike, type EventClass } from './events/event.js';
export {
  EntitlementRegistry,
  type EntitlementCrossCheck,
  type EntitlementSnapshot,
} from './entitlements.js';
export { EventSummarizerRegistry, type EventSummarizer } from './events/summarizer.js';
export {
  InMemoryEventBus,
  type EventLogWriter,
  type EventMeta,
  type IEventBus,
  type IEventHandler,
  type PendingEvent,
  type SubscribeOptions,
} from './events/event-bus.js';
export {
  DurableEventBus,
  OutboxDispatcher,
  type ClaimedDelivery,
  type DurableEventBusDeps,
  type OutboxDispatcherDeps,
  type OutboxDispatcherOptions,
  type OutboxEntry,
  type OutboxStore,
} from './events/durable-bus.js';
export { pgOutboxStore, type PgOutboxStoreOptions } from './adapters/outbox.js';
export {
  composeModules,
  defineModule,
  type KernelModule,
  type ModuleBuses,
  type ModuleWiring,
} from './module.js';
export { BaseEntity, TrackedChild, syncChildren } from './domain/entity.js';
export {
  DEFAULT_GUIDANCE,
  DomainError,
  InvalidInputError,
  MissingIdentityError,
  ModuleNotEnabledError,
  PermissionDeniedError,
  type ErrorKind,
} from './domain/error.js';
export { decodeCursor, encodeCursor } from './cursor.js';

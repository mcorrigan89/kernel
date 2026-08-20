// ═══ Dispatch: registration, lazy handlers, and the middleware onion ════════
//
// One bus implementation, two instances (commands, queries). Registration is
// lazy: modules register (MessageClass, factory) pairs; the handler is
// instantiated on first dispatch. The classic two-step DI failure ("bound
// but never eager-got, fails at runtime") can't happen — register() is one
// call, it feeds the catalog as a side effect, and a duplicate registration
// throws at startup. The wiring is correct or the process doesn't boot.
//
// dispatch() does two things before the onion that every transport then
// gets for free:
//
//   1. WIRE VALIDATION — the payload is parsed against the message's `input`
//      schema. Malformed input returns Err(InvalidInputError) as a value; no
//      middleware runs, no handler sees garbage.
//   2. IDENTITY MERGE — ctx.identity is spread OVER the parsed input, so
//      identity fields are never caller-supplied (a payload that tries is
//      silently overwritten) and handlers always see input + identity as one
//      typed payload.
//
// The onion is built inside-out: reduceRight starts from the handler call
// and wraps each middleware around it, so the FIRST middleware passed to
// use() ends up outermost. With use(logging, entitlement, transaction) the
// call order is logging → entitlement → transaction → handler: a denial is
// logged but never opens a transaction, and the handler runs innermost with
// the ambient tx in place. Handlers receive ONLY the message — ctx stops at
// the middleware boundary, which is why handlers can't special-case callers
// even if they wanted to.

import { err } from 'neverthrow';
import type { Catalog } from './catalog.js';
import type { CallerContext, IBusMiddleware, Next } from './context.js';
import { InvalidInputError, MissingIdentityError } from './domain/error.js';
import type { ICommand, IQuery, Message, MessageClass } from './messages.js';

export interface IMessageHandler<TMessage, TResult> {
  handle(message: TMessage): Promise<TResult>;
}

type AnyHandler = IMessageHandler<never, unknown>;
type HandlerFactory = () => AnyHandler;

abstract class MessageBus {
  private factories = new Map<string, HandlerFactory>();
  private instances = new Map<string, AnyHandler>();
  private middlewares: IBusMiddleware[] = [];

  constructor(private readonly catalog: Catalog) {}

  /** Outermost first — same onion as HTTP middleware. */
  use(...middlewares: IBusMiddleware[]): void {
    this.middlewares.push(...middlewares);
  }

  register(ctor: MessageClass, factory: HandlerFactory): void {
    if (this.factories.has(ctor.messageName)) {
      throw new Error(`bus: handler already registered for '${ctor.messageName}'`);
    }
    this.factories.set(ctor.messageName, factory);
    this.catalog.add(ctor);
  }

  protected async dispatch<TResult>(
    message: Message<TResult>,
    ctx: CallerContext,
  ): Promise<TResult> {
    const name = message.messageName;
    const factory = this.factories.get(name);
    if (!factory) throw new Error(`No handler registered for message: ${name}`);

    // wire validation + identity merge (see file header). The payload is
    // replaced with the PARSED input — zod defaults/coercions applied — and
    // the readonly is deliberately pierced here, in exactly one place: the
    // bus owns the payload's dispatch-time shape.
    const entry = this.catalog.get(name);
    if (entry) {
      const parsed = entry.input.safeParse(message.payload);
      if (!parsed.success) {
        return err(
          new InvalidInputError(
            name,
            parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          ),
        ) as TResult;
      }
      const payload = {
        ...(parsed.data as Record<string, unknown>),
        ...(ctx.identity as Record<string, unknown>),
      };
      (message as { payload: unknown }).payload = payload;

      // declared-required identity keys must have ARRIVED — a scoped message
      // dispatched from a scopeless ctx fails loudly here, not as an
      // undefined deep in a handler (kind: permission — the input was fine,
      // the caller's context is what's lacking)
      if (entry.identityRequired && entry.identityRequired.length > 0) {
        const missing = entry.identityRequired.filter(
          (key) => payload[key] === undefined || payload[key] === null,
        );
        if (missing.length > 0) {
          return err(new MissingIdentityError(name, missing)) as TResult;
        }
      }
    }

    let handler = this.instances.get(name);
    if (!handler) {
      handler = factory();
      this.instances.set(name, handler);
    }
    const resolved = handler;

    const invoke = this.middlewares.reduceRight<Next<TResult>>(
      (next, mw) => () => mw.execute(message, ctx, next),
      () => (resolved as IMessageHandler<Message<TResult>, TResult>).handle(message),
    );
    return invoke();
  }
}

// Two subclasses, not one bus with a flag: the type system keeps ICommand
// and IQuery from crossing wires, and the composition root gives each its
// own middleware stack — commands get the TransactionMiddleware, queries
// don't.
export class CommandBus extends MessageBus {
  send<TResult>(command: ICommand<TResult>, ctx: CallerContext): Promise<TResult> {
    return this.dispatch(command, ctx);
  }
}

export class QueryBus extends MessageBus {
  send<TResult>(query: IQuery<TResult>, ctx: CallerContext): Promise<TResult> {
    return this.dispatch(query, ctx);
  }
}

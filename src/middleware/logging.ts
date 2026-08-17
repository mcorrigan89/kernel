// Layer 1 of the onion — OUTERMOST, so it observes everything including
// entitlement denials (a denied dispatch is a fact worth logging). Every
// operation from every transport gets uniform structured logs — no handler
// ever calls the logger for plumbing. Note the asymmetry: an Err Result logs
// as WARN with its code/kind (modeled failure, expected in operation), while
// a thrown exception isn't caught here at all — crashes propagate to the
// transport as the anomalies they are.

import type { CallerContext, IBusMiddleware, Next } from '../context.js';
import { isResult } from '../context.js';
import { DomainError } from '../domain/error.js';

/** Any structured logger (pino, winston-with-adapters, console-shaped). */
export interface LoggerLike {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

function messageName(message: object): string {
  return (message as { messageName?: string }).messageName ?? message.constructor.name;
}

export class LoggingMiddleware implements IBusMiddleware {
  constructor(private readonly logger: LoggerLike) {}

  async execute<T>(message: object, ctx: CallerContext, next: Next<T>): Promise<T> {
    const name = messageName(message);
    const start = performance.now();
    const base = {
      message: name,
      requestId: ctx.requestId,
      transport: ctx.transport,
      actor: ctx.actor.type,
    };

    const result = await next();
    const ms = Math.round(performance.now() - start);

    if (isResult(result) && result.isErr()) {
      const error = result.error;
      this.logger.warn(
        {
          ...base,
          ms,
          code: error instanceof DomainError ? error.code : 'unknown',
          kind: error instanceof DomainError ? error.kind : 'unknown',
        },
        `${name} failed`,
      );
    } else {
      this.logger.info({ ...base, ms }, `${name} ok`);
    }
    return result;
  }
}

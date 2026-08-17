// Structured logging + the subscriber-failure hook. Swap console for pino or
// any LoggerLike — the middleware only needs info/warn.
import type { LoggerLike } from '@mcorrigan89/kernel';

export const logger: LoggerLike = {
  info: (obj, msg) => console.log(msg, obj),
  warn: (obj, msg) => console.warn(msg, obj),
};

/** A throwing subscriber is reported here and skipped — it never breaks the
 *  publisher or its siblings. Alert on this in production. */
export function onSubscriberError(error: unknown, eventType: string): void {
  console.error('subscriber failed', eventType, error);
}

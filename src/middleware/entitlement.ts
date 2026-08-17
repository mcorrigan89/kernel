// Layer 2 of the onion — THE enforcement point: filtering an agent's tool
// list is presentation; this guard is authorization. It applies identically
// to every transport — deny BEFORE the handler runs, as a typed Result in
// the normal error channel.
//
// Two independent axes, checked in order: `module` asks "did this caller's
// ORG enable the feature?" (entitlement — what they bought), `permission`
// asks "may this ROLE do it?" (authorization — who they are). Both read from
// the catalog entry and the ctx.grants the transport resolved — the
// middleware itself touches no database, so a denial costs microseconds and,
// because it runs before the transaction layer, never opens a transaction.
//
// The `as T` casts are the pragmatic cost of the phantom-typed generic: the
// middleware can't prove T is a Result, but every handler returns one.

import { err } from 'neverthrow';
import type { CallerContext, IBusMiddleware, Next } from '../context.js';
import type { Catalog } from '../catalog.js';
import { ModuleNotEnabledError, PermissionDeniedError } from '../domain/error.js';

function messageName(message: object): string {
  return (message as { messageName?: string }).messageName ?? message.constructor.name;
}

export class EntitlementMiddleware implements IBusMiddleware {
  constructor(private readonly catalog: Catalog) {}

  async execute<T>(message: object, ctx: CallerContext, next: Next<T>): Promise<T> {
    const entry = this.catalog.get(messageName(message));

    if (entry?.module && !ctx.grants.modules.has(entry.module)) {
      return err(new ModuleNotEnabledError(entry.module)) as T;
    }
    if (entry?.permission && !ctx.grants.permissions.has(entry.permission)) {
      return err(new PermissionDeniedError(entry.permission)) as T;
    }
    return next();
  }
}

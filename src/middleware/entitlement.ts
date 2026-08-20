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
import type { Catalog, CatalogEntry } from '../catalog.js';
import type { EntitlementRegistry } from '../entitlements.js';
import { ModuleNotEnabledError, PermissionDeniedError } from '../domain/error.js';

/** How much a DENIED caller learns — authorization topology is
 *  reconnaissance data, so what an error teaches is a per-caller policy:
 *
 *    'none'        — generic denial; nothing learned
 *    'requirement' — names the missing permission/module (the default:
 *                    mostly information the caller had, since agent surfaces
 *                    only show tools within their grants)
 *    'holders'     — adds which ROLES hold the permission ("ask an admin") —
 *                    opt-in, for staff agents and admin consoles
 *
 *  Whatever the caller learns, the LOGGER always gets full detail — the
 *  logging middleware sits outside this one. */
export type DenialDisclosure = 'none' | 'requirement' | 'holders';

export interface EntitlementMiddlewareOptions {
  /** required for 'holders' disclosure — the registry knows the role map */
  registry?: EntitlementRegistry;
  /** per-caller policy; default: always 'requirement' */
  disclosure?: (ctx: CallerContext, entry: CatalogEntry) => DenialDisclosure;
  /** modules treated as enabled for EVERY caller — for messages that must
   *  run before any grants exist (login, signup). Convention: key such
   *  messages to one module (e.g. 'public') and list it here. Permission
   *  checks still apply — public module ≠ public permission. */
  publicModules?: readonly string[];
}

function messageName(message: object): string {
  return (message as { messageName?: string }).messageName ?? message.constructor.name;
}

export class EntitlementMiddleware implements IBusMiddleware {
  constructor(
    private readonly catalog: Catalog,
    private readonly options: EntitlementMiddlewareOptions = {},
  ) {}

  async execute<T>(message: object, ctx: CallerContext, next: Next<T>): Promise<T> {
    const entry = this.catalog.get(messageName(message));

    if (
      entry?.module &&
      !ctx.grants.modules.has(entry.module) &&
      !this.options.publicModules?.includes(entry.module)
    ) {
      const error = new ModuleNotEnabledError(entry.module);
      const tier = this.options.disclosure?.(ctx, entry) ?? 'requirement';
      if (tier !== 'none') {
        error.guidance = `This operation needs the '${entry.module}' module enabled for the organization.`;
      }
      return err(error) as T;
    }
    if (entry?.permission && !ctx.grants.permissions.has(entry.permission)) {
      const error = new PermissionDeniedError(entry.permission);
      const tier = this.options.disclosure?.(ctx, entry) ?? 'requirement';
      if (tier === 'requirement') {
        error.guidance = `Requires the '${entry.permission}' permission, which this caller does not hold. Do not retry; tell the user this action is not available to them.`;
      } else if (tier === 'holders') {
        // downgrades gracefully to 'requirement' when no registry is wired
        const holders = this.options.registry?.holdersOf(entry.permission) ?? [];
        error.guidance =
          holders.length > 0
            ? `Requires the '${entry.permission}' permission, held by roles: ${holders.join(', ')}. Do not retry; suggest the user ask someone with one of those roles.`
            : `Requires the '${entry.permission}' permission, which this caller does not hold. Do not retry; tell the user this action is not available to them.`;
      }
      return err(error) as T;
    }
    return next();
  }
}

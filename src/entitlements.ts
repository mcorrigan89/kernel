// ═══ EntitlementRegistry: the authority vocabulary, DECLARED ════════════════
//
// The kernel always had the enforcement half of entitlements (the middleware
// checks ctx.grants against a message's module/permission) but no
// declaration half — WHERE do grants come from? What modules exist? Which
// permissions does 'admin' hold? Without this registry that knowledge is
// implicit: hand-written resolver functions matched by hope against the
// strings that happen to appear in message definitions.
//
// Same design DNA as the catalog and the summarizer registry — declarations
// live WITH the domain, collected at composition time:
//
//   // in a module's wiring:
//   m.entitlements((r) => r.declareModule('billing').grant('admin', 'invoices:write'));
//
//   // in the transport's grants resolution:
//   grants: { modules: tenantModules, permissions: registry.permissionsFor(session.role) }
//
// Three properties fall out:
//
//   · DELETABILITY — delete a domain's directory and its module key and
//     grants vanish; no orphaned 'gis:write' left in anyone's role.
//   · VALIDATION — once the vocabulary is declared, the catalog can be
//     checked against it at compose time: a typo'd permission on a message
//     stops the boot with its name, instead of creating an operation nobody
//     can ever call. (composeModules runs this automatically when both a
//     registry and a catalog are provided.)
//   · DISCLOSURE-READY — the registry knows which roles hold a permission,
//     so denial guidance CAN say "ask an admin" — gated by the middleware's
//     disclosure policy, because authorization topology is reconnaissance
//     data (see EntitlementMiddleware).
//
// What it deliberately is NOT: an authorization engine. Role semantics,
// tenant purchases, per-tenant custom roles, and anything ABAC-shaped stay
// app code — the registry answers only "what is grantable, and what does
// each role hold by default".

import type { Catalog } from './catalog.js';

export interface EntitlementSnapshot {
  modules: string[];
  roles: { role: string; permissions: string[] }[];
}

export interface EntitlementCrossCheck {
  /** messages referencing a permission nobody declared or granted — BUGS */
  unknownPermissions: { message: string; permission: string }[];
  /** messages keyed to a module nobody declared — BUGS */
  unknownModules: { message: string; module: string }[];
  /** declared/granted permissions no message checks — usually drift, not a bug */
  unusedPermissions: string[];
}

export class EntitlementRegistry {
  private readonly declaredModules = new Set<string>();
  private readonly declaredPermissions = new Set<string>();
  private readonly rolePermissions = new Map<string, Set<string>>();

  /** Called by a module at composition. Idempotent. */
  declareModule(...names: string[]): this {
    for (const name of names) this.declaredModules.add(name);
    return this;
  }

  /** Declare permissions that exist WITHOUT a baseline role grant — e.g.
   *  ones only ever granted through per-tenant custom roles. (grant() also
   *  declares, so this is only for the role-less case. Packaged domains use
   *  it: they know their permissions but never the app's roles.) */
  declarePermissions(...names: string[]): this {
    for (const name of names) this.declaredPermissions.add(name);
    return this;
  }

  /** Grant permissions to a role. ADDITIVE across modules — several domains
   *  grant to 'admin' and the role holds the union. */
  grant(role: string, ...permissions: string[]): this {
    const held = this.rolePermissions.get(role) ?? new Set<string>();
    for (const permission of permissions) {
      held.add(permission);
      this.declaredPermissions.add(permission);
    }
    this.rolePermissions.set(role, held);
    return this;
  }

  /** The baseline permission set for a role (a copy — mutate freely). */
  permissionsFor(role: string): Set<string> {
    return new Set(this.rolePermissions.get(role) ?? []);
  }

  /** Which roles hold a permission — the data behind 'holders' disclosure. */
  holdersOf(permission: string): string[] {
    return [...this.rolePermissions.entries()]
      .filter(([, held]) => held.has(permission))
      .map(([role]) => role)
      .toSorted();
  }

  get modules(): string[] {
    return [...this.declaredModules].toSorted();
  }

  get roles(): string[] {
    return [...this.rolePermissions.keys()].toSorted();
  }

  knowsModule(name: string): boolean {
    return this.declaredModules.has(name);
  }

  knowsPermission(name: string): boolean {
    return this.declaredPermissions.has(name);
  }

  /** The permissions matrix, for admin UIs and (deliberately gated) agent
   *  surfaces. NEVER wired to a transport by the kernel — exposing it is an
   *  app decision, behind a permission-gated message. The role filter serves
   *  the middle ground: show a team-lead their org's roles, not the
   *  platform-staff ones. */
  snapshot(options: { role?: (role: string) => boolean } = {}): EntitlementSnapshot {
    const include = options.role ?? (() => true);
    return {
      modules: this.modules,
      roles: this.roles
        .filter(include)
        .map((role) => ({ role, permissions: [...this.permissionsFor(role)].toSorted() })),
    };
  }

  /** Validate the catalog against the declared vocabulary. Unknown
   *  references are bugs (composeModules THROWS on them when a registry is
   *  provided); unused declarations are reported for the app to log —
   *  usually a deleted operation's leftovers, legitimate mid-refactor. */
  crossCheck(catalog: Catalog): EntitlementCrossCheck {
    const referenced = new Set<string>();
    const unknownPermissions: EntitlementCrossCheck['unknownPermissions'] = [];
    const unknownModules: EntitlementCrossCheck['unknownModules'] = [];
    for (const entry of catalog.list()) {
      if (entry.permission) {
        referenced.add(entry.permission);
        if (!this.knowsPermission(entry.permission)) {
          unknownPermissions.push({ message: entry.name, permission: entry.permission });
        }
      }
      if (entry.module && !this.knowsModule(entry.module)) {
        unknownModules.push({ message: entry.name, module: entry.module });
      }
    }
    return {
      unknownPermissions,
      unknownModules,
      unusedPermissions: [...this.declaredPermissions].filter((p) => !referenced.has(p)).toSorted(),
    };
  }
}

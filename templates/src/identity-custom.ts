// The actor vocabulary and grants — CUSTOM vocabulary variant: this app
// declares exactly the actors that are true of it, instead of importing the
// five-actor preset. Augment via the /registry subpath (the declaration
// site); until at least one actor is declared, Actor is `never` and no
// caller context can be constructed — by design.
import type { Grants } from '@mcorrigan89/kernel';
import type { AppIdentity } from './messages.js';

declare module '@mcorrigan89/kernel/registry' {
  interface ActorRegistry {
    /** a person, acting directly */
    user: { userId: string };
    /** reactive subscribers, jobs — machine actors with a name */
    system: { name: string };
  }
}

// TODO: resolve grants per session (org modules + role permissions). These
// wide defaults exist so the scaffold runs; production apps replace them.
export const defaultGrants: Grants = {
  modules: new Set(['widgets']),
  permissions: new Set(['widgets:read', 'widgets:write']),
};

export const systemGrants: Grants = {
  modules: new Set(['widgets']),
  permissions: new Set(['widgets:read', 'widgets:write']),
};
export const systemIdentity: AppIdentity = { tenantId: 'system', byUserId: 'system' };

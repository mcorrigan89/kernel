// The actor vocabulary and grants. Actors answer "who did this" in the audit
// log; grants answer "what may this caller do" — deliberately separate axes.
import '@mcorrigan89/kernel/actors'; // the classic five: user/agent/rule/system/seed
import type { Grants } from '@mcorrigan89/kernel';
import type { AppIdentity } from './messages.js';

// TODO: resolve grants per session (org modules + role permissions). These
// wide defaults exist so the scaffold runs; production apps replace them.
export const defaultGrants: Grants = {
  modules: new Set(['widgets']),
  permissions: new Set(['widgets:read', 'widgets:write']),
};

// The authority reactive subscribers act with (typically org-level), and the
// identity their dispatches are scoped by. Reactions are recorded as
// {type:'system'} actors — never a person.
export const systemGrants: Grants = {
  modules: new Set(['widgets']),
  permissions: new Set(['widgets:read', 'widgets:write']),
};
export const systemIdentity: AppIdentity = { tenantId: 'system', byUserId: 'system' };

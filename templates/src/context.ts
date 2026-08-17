// Per-request context building. THIS file resolves identity (session/header
// -> actor, grants, scoping fields — app code); the kernel's callerContext()
// encodes the entry-point invariants (hop 0, fresh requestId). Never share a
// context as a module singleton — build one per request.
import { callerContext, type CallerContext, type Grants } from '@mcorrigan89/kernel';
import { defaultGrants } from './identity.js';
import type { AppIdentity } from './messages.js';

export function makeCallerContext(args: {
  userId: string;
  tenantId?: string;
  grants?: Grants;
}): CallerContext<AppIdentity> {
  // TODO: replace with real session resolution (verify the token, load the
  // user's org + role, resolve grants from them).
  return callerContext({
    transport: 'http',
    actor: { type: 'user', userId: args.userId },
    grants: args.grants ?? defaultGrants,
    identity: { tenantId: args.tenantId ?? 'default', byUserId: args.userId },
  });
}

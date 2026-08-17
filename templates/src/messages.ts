// The ONE message kit for the whole app. Every domain imports command/query
// from here, so every payload carries the same identity shape — merged in by
// the bus from ctx.identity, never supplied by callers.
import { z } from 'zod';
import { createMessageKit } from '@mcorrigan89/kernel';

// TODO: your scoping fields — whatever every operation must be scoped by
// (e.g. organizationId, workspaceId; or narrow to {} for single-tenant).
export const identitySchema = z.object({
  tenantId: z.string(),
  byUserId: z.string(),
});

export type AppIdentity = z.output<typeof identitySchema>;

export const { command, query } = createMessageKit(identitySchema);

// ═══ @mcorrigan89/kernel/audit ══════════════════════════════════════════════
//
// The audit surface as a PACKAGED DOMAIN: two queries over the event log —
// audit.list (pageable activity, newest first) and audit.explain (the causal
// chain up + the consequence tree down) — shipped as a module FACTORY,
// because messages must be minted by the app's kit (see module.ts for the
// pattern). One call and the queries exist in your catalog: agent tools,
// MCP, entitlement-gated routes, all derived.
//
//   const audit = auditModule({ kit, reader: pgAuditReader({ client: pool, scopes: [...] }) });
//   composeModules(buses, [...modules, audit.module]);

export {
  auditModule,
  auditEventTypesOutput,
  auditExplainInput,
  auditExplainOutput,
  auditListInput,
  auditPageDTO,
  type AuditModuleOptions,
  type SummaryProvider,
} from './module.js';
export {
  AuditEventNotFound,
  auditEntryDTO,
  memoryAuditReader,
  type AuditEntry,
  type AuditListArgs,
  type AuditLogReader,
  type AuditRow,
} from './reader.js';
export { pgAuditReader, type PgAuditReaderOptions } from '../adapters/audit-reader.js';

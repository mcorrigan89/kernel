// ═══ The spec store — revisions of a scope's blueprint ═════════════════════
//
// One row per revision: the markdown a person wrote (or the renderer
// produced), the blueprint it compiled to, the plan and test results at
// compile time, and — once applied — when. A scope has at most one DRAFT;
// applying it makes it `applied` and the previous applied revision
// `superseded`. Rollback is "apply revision N−1" — the store keeps every
// applied blueprint, so it is always there.
//
// Same tenancy contract as the fact and rule repositories: every method
// receives the dispatched message's payload (wire input plus injected
// identity) and the implementation interprets the scoping keys.

import type { Blueprint } from './document.js';
import type { ScopeRef } from './surface.js';

export type RevisionStatus = 'draft' | 'applied' | 'superseded';

export interface SpecRevision {
  id: string;
  scopeName: string;
  scope: ScopeRef;
  /** 1, 2, 3… per scope */
  revision: number;
  status: RevisionStatus;
  markdown?: string | undefined;
  blueprint: Blueprint;
  /** content version of the blueprint's sections */
  version: string;
  /** the last plan computed for it (a draft's, or the one applied) */
  plan?: unknown;
  createdBy: unknown;
  createdAt: Date;
  updatedAt: Date;
  appliedAt?: Date | undefined;
}

export interface SpecStore {
  list(
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ): Promise<SpecRevision[]>;
  byId(id: string, payload: Record<string, unknown>): Promise<SpecRevision | undefined>;
  draft(
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ): Promise<SpecRevision | undefined>;
  applied(
    scopeName: string,
    scope: ScopeRef,
    payload: Record<string, unknown>,
  ): Promise<SpecRevision | undefined>;
  save(revision: SpecRevision, payload: Record<string, unknown>): Promise<void>;
}

const sameScope = (a: ScopeRef, b: ScopeRef) => JSON.stringify(a) === JSON.stringify(b);

/** In-memory store for tests and demos. */
export function memorySpecStore(): SpecStore & { revisions: Map<string, SpecRevision> } {
  const revisions = new Map<string, SpecRevision>();
  const of = (scopeName: string, scope: ScopeRef) =>
    [...revisions.values()]
      .filter((r) => r.scopeName === scopeName && sameScope(r.scope, scope))
      .toSorted((a, b) => a.revision - b.revision);
  return {
    revisions,
    async list(scopeName, scope) {
      return of(scopeName, scope);
    },
    async byId(id) {
      return revisions.get(id);
    },
    async draft(scopeName, scope) {
      return of(scopeName, scope).find((r) => r.status === 'draft');
    },
    async applied(scopeName, scope) {
      return of(scopeName, scope).findLast((r) => r.status === 'applied');
    },
    async save(revision) {
      revisions.set(revision.id, revision);
    },
  };
}
